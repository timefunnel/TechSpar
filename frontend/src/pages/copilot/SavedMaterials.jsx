import { Button } from "@/components/ui/button";

export default function SavedMaterials({ value, filename }) {
  const json = JSON.stringify(value, null, 2);
  const download = () => {
    const url = URL.createObjectURL(new Blob([json], { type: "application/json;charset=utf-8" }));
    const link = document.createElement("a"); link.href = url; link.download = filename; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <details className="border border-border rounded-xl p-4 min-w-0">
    <summary className="cursor-pointer text-sm font-medium">查看完整模型材料</summary>
    <p className="mt-3 text-sm text-dim">保留的原请求、参数和模型原文。</p>
    <pre className="my-3 max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs leading-6">{json}</pre>
    <Button size="sm" variant="outline" onClick={download}>导出原材料</Button>
  </details>;
}
