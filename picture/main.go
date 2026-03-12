package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
)

const (
	canvasWidth      = 6000
	canvasHeight     = 6000
	chunkSize        = 256
	overviewScale    = 10
	overviewWidth    = canvasWidth / overviewScale
	overviewHeight   = canvasHeight / overviewScale
	maxCredits       = 100
	refillSeconds    = 180
	historyKeepHours = 72

	overviewKey      = "canvas:overview"
	chunkKeyPrefix   = "canvas:chunk:"
	snapshotSetKey   = "canvas:snapshots"
	lastSnapshotKey  = "canvas:last_snapshot_hour"
	snapshotKeyPrefx = "canvas:snap:"
)

var (
	up = websocket.Upgrader{
		ReadBufferSize:  1024,
		WriteBufferSize: 1024,
		CheckOrigin: func(r *http.Request) bool {
			return true
		},
	}

	conns   = map[*websocket.Conn]struct{}{}
	connsMu sync.Mutex

	rdb *redis.Client
)

type wsMessage struct {
	Type   string `json:"type"`
	X      int    `json:"x,omitempty"`
	Y      int    `json:"y,omitempty"`
	Color  string `json:"color,omitempty"`
	Online int    `json:"online,omitempty"`
}

type pixelRequest struct {
	X     int    `json:"x"`
	Y     int    `json:"y"`
	Color string `json:"color"`
}

type apiResponse struct {
	Ok           bool   `json:"ok"`
	Credits      int    `json:"credits,omitempty"`
	NextRefillIn int64  `json:"nextRefillIn,omitempty"`
	Error        string `json:"error,omitempty"`
}

const creditLua = `
local credits = tonumber(redis.call("GET", KEYS[1]) or "-1")
local last = tonumber(redis.call("GET", KEYS[2]) or "0")
local now = tonumber(ARGV[1])
local interval = tonumber(ARGV[2])
local max = tonumber(ARGV[3])
local consume = tonumber(ARGV[4])

if credits < 0 then
  credits = max
  last = now
end

local elapsed = now - last
if elapsed >= interval then
  local delta = math.floor(elapsed / interval)
  credits = math.min(max, credits + delta)
  last = last + delta * interval
end

local allowed = 1
if consume == 1 then
  if credits <= 0 then
    allowed = 0
  else
    credits = credits - 1
  end
end

redis.call("SET", KEYS[1], credits)
redis.call("SET", KEYS[2], last)
return {allowed, credits, last}
`

func main() {
	ctx := context.Background()
	rdb = newRedisClient()

	if err := ensureOverview(ctx); err != nil {
		log.Fatal(err)
	}
	if err := saveSnapshotIfNeeded(ctx); err != nil {
		log.Printf("snapshot init error: %v", err)
	}
	go snapshotLoop(ctx)

	server := gin.Default()
	server.Use(userMiddleware())

	server.Static("/static", "./static")
	server.GET("/", func(c *gin.Context) {
		c.File("./static/chat.html")
	})
	server.GET("/history", func(c *gin.Context) {
		c.File("./static/history.html")
	})

	server.GET("/api/config", func(c *gin.Context) {
		c.JSON(200, gin.H{
			"width":          canvasWidth,
			"height":         canvasHeight,
			"chunkSize":      chunkSize,
			"overviewWidth":  overviewWidth,
			"overviewHeight": overviewHeight,
			"maxCredits":     maxCredits,
			"refillSeconds":  refillSeconds,
			"historyKeep":    historyKeepHours,
		})
	})

	server.GET("/api/me", func(c *gin.Context) {
		uid := getUID(c)
		allowed, credits, nextRefill, err := evalCredits(c.Request.Context(), uid, false)
		if err != nil {
			c.JSON(500, apiResponse{Ok: false, Error: "redis_error"})
			return
		}
		_ = allowed
		c.JSON(200, apiResponse{Ok: true, Credits: credits, NextRefillIn: nextRefill})
	})

	server.GET("/api/overview", func(c *gin.Context) {
		data, err := rdb.Get(c.Request.Context(), overviewKey).Bytes()
		if err != nil {
			c.JSON(500, gin.H{"ok": false, "error": "redis_error"})
			return
		}
		c.JSON(200, gin.H{"ok": true, "width": overviewWidth, "height": overviewHeight, "canvas": base64.StdEncoding.EncodeToString(data)})
	})

	server.GET("/api/chunk", func(c *gin.Context) {
		cx, err1 := strconv.Atoi(c.Query("cx"))
		cy, err2 := strconv.Atoi(c.Query("cy"))
		if err1 != nil || err2 != nil {
			c.JSON(400, gin.H{"ok": false, "error": "bad_request"})
			return
		}
		if cx < 0 || cy < 0 || cx >= chunkCountX() || cy >= chunkCountY() {
			c.JSON(400, gin.H{"ok": false, "error": "out_of_range"})
			return
		}
		data, w, h, err := getChunk(c.Request.Context(), cx, cy)
		if err != nil {
			c.JSON(500, gin.H{"ok": false, "error": "redis_error"})
			return
		}
		c.JSON(200, gin.H{
			"ok":     true,
			"cx":     cx,
			"cy":     cy,
			"width":  w,
			"height": h,
			"data":   base64.StdEncoding.EncodeToString(data),
		})
	})

	server.POST("/api/pixel", func(c *gin.Context) {
		var req pixelRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			c.JSON(400, apiResponse{Ok: false, Error: "bad_request"})
			return
		}
		if req.X < 0 || req.X >= canvasWidth || req.Y < 0 || req.Y >= canvasHeight {
			c.JSON(400, apiResponse{Ok: false, Error: "out_of_range"})
			return
		}
		color, rgb, err := normalizeColor(req.Color)
		if err != nil {
			c.JSON(400, apiResponse{Ok: false, Error: "bad_color"})
			return
		}

		uid := getUID(c)
		allowed, credits, nextRefill, err := evalCredits(c.Request.Context(), uid, true)
		if err != nil {
			c.JSON(500, apiResponse{Ok: false, Error: "redis_error"})
			return
		}
		if !allowed {
			c.JSON(429, apiResponse{Ok: false, Credits: credits, NextRefillIn: nextRefill, Error: "no_credits"})
			return
		}

		cx, cy := req.X/chunkSize, req.Y/chunkSize
		chunkW := chunkWidth(cx)
		chunkH := chunkHeight(cy)
		localX := req.X - cx*chunkSize
		localY := req.Y - cy*chunkSize
		if localX < 0 || localY < 0 || localX >= chunkW || localY >= chunkH {
			c.JSON(400, apiResponse{Ok: false, Error: "out_of_range"})
			return
		}

		if err := ensureChunk(c.Request.Context(), cx, cy); err != nil {
			c.JSON(500, apiResponse{Ok: false, Error: "redis_error"})
			return
		}

		offset := (localY*chunkW + localX) * 3
		if err := rdb.SetRange(c.Request.Context(), chunkKey(cx, cy), int64(offset), string(rgb)).Err(); err != nil {
			c.JSON(500, apiResponse{Ok: false, Error: "redis_error"})
			return
		}

		ovX := req.X / overviewScale
		ovY := req.Y / overviewScale
		if ovX >= 0 && ovX < overviewWidth && ovY >= 0 && ovY < overviewHeight {
			ovOffset := (ovY*overviewWidth + ovX) * 3
			_ = rdb.SetRange(c.Request.Context(), overviewKey, int64(ovOffset), string(rgb)).Err()
		}

		broadcast(wsMessage{Type: "pixel", X: req.X, Y: req.Y, Color: color})
		c.JSON(200, apiResponse{Ok: true, Credits: credits, NextRefillIn: nextRefill})
	})

	server.GET("/api/history/list", func(c *gin.Context) {
		items, err := rdb.ZRange(c.Request.Context(), snapshotSetKey, 0, -1).Result()
		if err != nil {
			c.JSON(500, gin.H{"ok": false, "error": "redis_error"})
			return
		}
		list := make([]gin.H, 0, len(items))
		for _, key := range items {
			list = append(list, gin.H{
				"key":   key,
				"label": hourLabel(key),
			})
		}
		c.JSON(200, gin.H{"ok": true, "items": list})
	})

	server.GET("/api/history/:hour", func(c *gin.Context) {
		hourKey := c.Param("hour")
		if len(hourKey) != 10 {
			c.JSON(400, gin.H{"ok": false, "error": "bad_hour"})
			return
		}
		data, err := rdb.Get(c.Request.Context(), snapshotKeyPrefx+hourKey).Bytes()
		if err != nil {
			c.JSON(404, gin.H{"ok": false, "error": "not_found"})
			return
		}
		c.JSON(200, gin.H{"ok": true, "canvas": base64.StdEncoding.EncodeToString(data)})
	})

	server.GET("/ws", func(c *gin.Context) {
		conn, err := up.Upgrade(c.Writer, c.Request, nil)
		if err != nil {
			log.Print("upgrade", err)
			return
		}

		addConn(conn)
		defer func() {
			_ = conn.Close()
			removeConn(conn)
			broadcastCount()
		}()
		broadcastCount()

		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				break
			}
		}
	})

	if err := server.Run(":80"); err != nil {
		return
	}
}

func newRedisClient() *redis.Client {
	addr := getenv("REDIS_ADDR", "localhost:6379")
	password := getenv("REDIS_PASSWORD", "")
	dbStr := getenv("REDIS_DB", "0")
	db, _ := strconv.Atoi(dbStr)
	return redis.NewClient(&redis.Options{
		Addr:     addr,
		Password: password,
		DB:       db,
	})
}

func ensureOverview(ctx context.Context) error {
	size := int64(overviewWidth * overviewHeight * 3)
	exists, err := rdb.Exists(ctx, overviewKey).Result()
	if err != nil {
		return err
	}
	if exists > 0 {
		curr, err := rdb.StrLen(ctx, overviewKey).Result()
		if err != nil {
			return err
		}
		if curr == size {
			return nil
		}
	}
	buf := make([]byte, size)
	for i := 0; i < len(buf); i++ {
		buf[i] = 0xFF
	}
	return rdb.Set(ctx, overviewKey, buf, 0).Err()
}

func getChunk(ctx context.Context, cx, cy int) ([]byte, int, int, error) {
	key := chunkKey(cx, cy)
	w := chunkWidth(cx)
	h := chunkHeight(cy)
	data, err := rdb.Get(ctx, key).Bytes()
	if err == nil {
		if len(data) == w*h*3 {
			return data, w, h, nil
		}
	}
	if err != nil && err != redis.Nil {
		return nil, 0, 0, err
	}
	if err := ensureChunk(ctx, cx, cy); err != nil {
		return nil, 0, 0, err
	}
	data, err = rdb.Get(ctx, key).Bytes()
	if err != nil {
		return nil, 0, 0, err
	}
	return data, w, h, nil
}

func ensureChunk(ctx context.Context, cx, cy int) error {
	key := chunkKey(cx, cy)
	w := chunkWidth(cx)
	h := chunkHeight(cy)
	size := int64(w * h * 3)
	curr, err := rdb.StrLen(ctx, key).Result()
	if err != nil && err != redis.Nil {
		return err
	}
	if curr == size {
		return nil
	}
	buf := make([]byte, size)
	for i := 0; i < len(buf); i++ {
		buf[i] = 0xFF
	}
	return rdb.Set(ctx, key, buf, 0).Err()
}

func snapshotLoop(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for range ticker.C {
		if err := saveSnapshotIfNeeded(ctx); err != nil {
			log.Printf("snapshot error: %v", err)
		}
	}
}

func saveSnapshotIfNeeded(ctx context.Context) error {
	now := time.Now()
	hourKey := now.Format("2006010215")
	last, err := rdb.Get(ctx, lastSnapshotKey).Result()
	if err == nil && last == hourKey {
		return nil
	}

	data, err := rdb.Get(ctx, overviewKey).Bytes()
	if err != nil {
		return err
	}

	if err := rdb.Set(ctx, snapshotKeyPrefx+hourKey, data, 0).Err(); err != nil {
		return err
	}
	if err := rdb.ZAdd(ctx, snapshotSetKey, redis.Z{Score: float64(now.Unix()), Member: hourKey}).Err(); err != nil {
		return err
	}
	if err := rdb.Set(ctx, lastSnapshotKey, hourKey, 0).Err(); err != nil {
		return err
	}

	if historyKeepHours > 0 {
		cutoff := now.Add(-time.Duration(historyKeepHours) * time.Hour).Unix()
		oldKeys, _ := rdb.ZRangeByScore(ctx, snapshotSetKey, &redis.ZRangeBy{
			Min: "-inf",
			Max: strconv.FormatInt(cutoff-1, 10),
		}).Result()
		if len(oldKeys) > 0 {
			for _, k := range oldKeys {
				_ = rdb.Del(ctx, snapshotKeyPrefx+k).Err()
			}
			_ = rdb.ZRemRangeByScore(ctx, snapshotSetKey, "-inf", strconv.FormatInt(cutoff-1, 10)).Err()
		}
	}

	return nil
}

func evalCredits(ctx context.Context, uid string, consume bool) (bool, int, int64, error) {
	script := redis.NewScript(creditLua)
	now := time.Now().Unix()
	res, err := script.Run(ctx, rdb, []string{creditsKey(uid), lastRefillKey(uid)}, now, refillSeconds, maxCredits, boolToInt(consume)).Result()
	if err != nil {
		return false, 0, 0, err
	}
	parts, ok := res.([]interface{})
	if !ok || len(parts) < 3 {
		return false, 0, 0, err
	}
	allowed := toInt64(parts[0]) == 1
	credits := int(toInt64(parts[1]))
	lastRefill := toInt64(parts[2])

	nextRefill := int64(0)
	if credits < maxCredits {
		elapsed := now - lastRefill
		interval := int64(refillSeconds)
		mod := elapsed % interval
		nextRefill = interval - mod
		if nextRefill < 0 {
			nextRefill = 0
		}
	}

	return allowed, credits, nextRefill, nil
}

func normalizeColor(input string) (string, []byte, error) {
	v := strings.TrimSpace(input)
	v = strings.TrimPrefix(v, "#")
	if len(v) != 6 {
		return "", nil, errInvalidColor()
	}
	raw, err := hex.DecodeString(v)
	if err != nil || len(raw) != 3 {
		return "", nil, errInvalidColor()
	}
	return "#" + strings.ToUpper(v), raw, nil
}

func errInvalidColor() error {
	return strconv.ErrSyntax
}

func userMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		uid, err := c.Cookie("uid")
		if err != nil || uid == "" {
			uid = newUID()
			c.SetCookie("uid", uid, 365*24*3600, "/", "", false, true)
		}
		c.Set("uid", uid)
		c.Next()
	}
}

func getUID(c *gin.Context) string {
	if v, ok := c.Get("uid"); ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

func newUID() string {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 10)
	}
	return hex.EncodeToString(buf)
}

func broadcast(msg wsMessage) {
	connsMu.Lock()
	list := make([]*websocket.Conn, 0, len(conns))
	for c := range conns {
		list = append(list, c)
	}
	connsMu.Unlock()

	payload, err := json.Marshal(msg)
	if err != nil {
		return
	}
	removed := false
	for _, c := range list {
		if err := c.WriteMessage(websocket.TextMessage, payload); err != nil {
			_ = c.Close()
			removeConn(c)
			removed = true
		}
	}
	if removed {
		broadcastCount()
	}
}

func addConn(c *websocket.Conn) {
	connsMu.Lock()
	conns[c] = struct{}{}
	connsMu.Unlock()
}

func removeConn(c *websocket.Conn) {
	connsMu.Lock()
	delete(conns, c)
	connsMu.Unlock()
}

func broadcastCount() {
	connsMu.Lock()
	count := len(conns)
	list := make([]*websocket.Conn, 0, count)
	for c := range conns {
		list = append(list, c)
	}
	connsMu.Unlock()

	payload, err := json.Marshal(wsMessage{Type: "online", Online: count})
	if err != nil {
		return
	}
	removed := false
	for _, c := range list {
		if err := c.WriteMessage(websocket.TextMessage, payload); err != nil {
			_ = c.Close()
			removeConn(c)
			removed = true
		}
	}
	if removed {
		broadcastCount()
	}
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

func toInt64(v interface{}) int64 {
	switch t := v.(type) {
	case int64:
		return t
	case int:
		return int64(t)
	case string:
		n, _ := strconv.ParseInt(t, 10, 64)
		return n
	case []byte:
		n, _ := strconv.ParseInt(string(t), 10, 64)
		return n
	default:
		return 0
	}
}

func creditsKey(uid string) string {
	return "user:" + uid + ":credits"
}

func lastRefillKey(uid string) string {
	return "user:" + uid + ":last_refill"
}

func hourLabel(key string) string {
	if len(key) != 10 {
		return key
	}
	t, err := time.ParseInLocation("2006010215", key, time.Local)
	if err != nil {
		return key
	}
	return t.Format("2006-01-02 15:00")
}

func getenv(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func chunkKey(cx, cy int) string {
	return chunkKeyPrefix + strconv.Itoa(cx) + ":" + strconv.Itoa(cy)
}

func chunkWidth(cx int) int {
	start := cx * chunkSize
	remain := canvasWidth - start
	if remain <= 0 {
		return 0
	}
	if remain > chunkSize {
		return chunkSize
	}
	return remain
}

func chunkHeight(cy int) int {
	start := cy * chunkSize
	remain := canvasHeight - start
	if remain <= 0 {
		return 0
	}
	if remain > chunkSize {
		return chunkSize
	}
	return remain
}

func chunkCountX() int {
	count := canvasWidth / chunkSize
	if canvasWidth%chunkSize != 0 {
		count++
	}
	return count
}

func chunkCountY() int {
	count := canvasHeight / chunkSize
	if canvasHeight%chunkSize != 0 {
		count++
	}
	return count
}
