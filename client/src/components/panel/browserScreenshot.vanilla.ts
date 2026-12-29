// plan-flow22-1 两个工作台共用原图坐标和导出逻辑，避免预览与实际提交的批注错位。
export const tools = [
  { value: "rectangle", label: "矩形" }, { value: "ellipse", label: "椭圆" }, { value: "arrow", label: "箭头" },
  { value: "pen", label: "画笔" }, { value: "number", label: "序号" }, { value: "text", label: "文字" },
  { value: "mosaic", label: "马赛克" }, { value: "crop", label: "裁剪" },
] as const;
export type Tool = (typeof tools)[number]["value"];
export type Point = { x: number; y: number };
export type Mark = { tool: Tool; points: Point[]; color: string; width: number; label?: string };
type Region = Point & { width: number; height: number };
export const colors = [
  { value: "#e03942", label: "红色" }, { value: "#3478f6", label: "蓝色" }, { value: "#159a62", label: "绿色" },
  { value: "#e38219", label: "橙色" }, { value: "#ffffff", label: "白色" }, { value: "#18181b", label: "黑色" },
];
export const widths = [{ value: "2", label: "细线" }, { value: "4", label: "中线" }, { value: "8", label: "粗线" }];

export function region(mark: Mark): Region {
  const first = mark.points[0];
  const last = mark.points[mark.points.length - 1];
  const x = Math.floor(Math.min(first.x, last.x));
  const y = Math.floor(Math.min(first.y, last.y));
  return { x, y, width: Math.ceil(Math.max(first.x, last.x)) - x, height: Math.ceil(Math.max(first.y, last.y)) - y };
}

function drawMark(ctx: CanvasRenderingContext2D, mark: Mark) {
  const first = mark.points[0];
  const last = mark.points[mark.points.length - 1];
  const box = region(mark);
  ctx.save();
  ctx.strokeStyle = ctx.fillStyle = mark.color;
  ctx.lineWidth = mark.width;
  ctx.lineCap = ctx.lineJoin = "round";
  switch (mark.tool) {
    case "rectangle": ctx.strokeRect(box.x, box.y, box.width, box.height); break;
    case "ellipse":
      ctx.beginPath();
      ctx.ellipse(box.x + box.width / 2, box.y + box.height / 2, box.width / 2, box.height / 2, 0, 0, 2 * Math.PI);
      ctx.stroke();
      break;
    case "arrow": {
      const angle = Math.atan2(last.y - first.y, last.x - first.x);
      const head = Math.max(10, mark.width * 4);
      ctx.beginPath(); ctx.moveTo(first.x, first.y); ctx.lineTo(last.x, last.y);
      for (const direction of [-1, 1]) {
        ctx.moveTo(last.x, last.y);
        ctx.lineTo(last.x - head * Math.cos(angle + direction * 0.55), last.y - head * Math.sin(angle + direction * 0.55));
      }
      ctx.stroke();
      break;
    }
    case "pen":
      ctx.beginPath(); ctx.moveTo(first.x, first.y);
      for (const point of mark.points.slice(1)) ctx.lineTo(point.x, point.y);
      if (mark.points.length === 1) ctx.lineTo(first.x + 0.01, first.y);
      ctx.stroke();
      break;
    case "number": {
      const radius = Math.max(11, mark.width * 3);
      ctx.beginPath(); ctx.arc(first.x, first.y, radius, 0, 2 * Math.PI); ctx.fill();
      ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 2; ctx.stroke();
      ctx.fillStyle = mark.color === "#ffffff" ? "#18181b" : "#ffffff";
      ctx.font = `bold ${Math.round(radius * 1.15)}px sans-serif`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(mark.label ?? "", first.x, first.y);
      break;
    }
    case "text":
      ctx.font = `bold ${Math.max(14, mark.width * 4)}px sans-serif`;
      ctx.textBaseline = "top"; ctx.lineWidth = 3;
      ctx.strokeStyle = mark.color === "#ffffff" ? "#18181b" : "#ffffff";
      ctx.strokeText(mark.label ?? "", first.x, first.y); ctx.fillText(mark.label ?? "", first.x, first.y);
      break;
    case "mosaic": {
      if (box.width < 1 || box.height < 1) break;
      const tile = Math.max(16, mark.width * 6);
      const small = document.createElement("canvas");
      small.width = Math.ceil(box.width / tile); small.height = Math.ceil(box.height / tile);
      const reduced = small.getContext("2d");
      if (!reduced) break;
      reduced.drawImage(ctx.canvas, box.x, box.y, box.width, box.height, 0, 0, small.width, small.height);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(small, box.x, box.y, box.width, box.height);
      break;
    }
    case "crop": break;
  }
  ctx.restore();
}

export function compose(canvas: HTMLCanvasElement, image: HTMLImageElement, marks: Mark[], preview: boolean) {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法绘制截图");
  ctx.drawImage(image, 0, 0);
  for (const mark of marks) drawMark(ctx, mark);
  const crop = [...marks].reverse().find((mark) => mark.tool === "crop");
  const box = crop ? region(crop) : null;
  if (preview && box) {
    ctx.save();
    ctx.fillStyle = "rgba(15, 15, 15, .45)";
    ctx.beginPath(); ctx.rect(0, 0, canvas.width, canvas.height); ctx.rect(box.x, box.y, box.width, box.height);
    ctx.fill("evenodd");
    ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
    ctx.strokeRect(box.x, box.y, box.width, box.height);
    ctx.restore();
  }
  return box;
}
