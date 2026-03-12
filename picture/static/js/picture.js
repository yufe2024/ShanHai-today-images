   var c=document.getElementById("cv")
    var ctx=c.getContext("2d")
    let drawing = false;

    c.width = 800;
    c.height = 500;

    alert("sdf")
    console.log("OK")

    ctx.lineWidth = 3; // 线条宽度
    ctx.lineCap = 'round'; // 线条端点圆润（避免锯齿）
    ctx.lineJoin = 'round'; // 线条拐角圆润
    ctx.strokeStyle = '#e74c3c'; // 线条颜色

c.addEventListener('mousedown', (e) => {
    drawing = true;
    ctx.beginPath(); // 开启新路径
    ctx.moveTo(e.offsetX, e.offsetY); // 移动到初始点
});

// 2. 移动鼠标：绘制线条
c.addEventListener('mousemove', (e) => {
    if (!drawing) return;
    ctx.lineTo(e.offsetX, e.offsetY); // 连接到当前坐标
    ctx.stroke(); // 渲染线条
});

c.addEventListener('mouseup', () => {
    drawing = false;
});