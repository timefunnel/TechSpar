import { useEffect, useState } from "react";
import { useParams, Navigate } from "react-router-dom";
import { Toaster } from "sonner";
import { useResumeStore } from "@/resume/store/useResumeStore";
import { ReviewContext } from "@/resume/advice/ReviewContext";
import { subscribeResumeAccount } from "@/resume/store/resumeAccount";
import ResumeWorkbenchPage from "@/resume/WorkbenchPage";
import "@/resume/styles/resume.css";
import "@/resume/styles/tiptap.css";
import "@/resume/styles/fonts";

// 工作台外壳:把路由参数同步到 store,再渲染移植过来的编辑工作台
export default function ResumeEditor() {
  const { id } = useParams();
  const [previous, setPrevious] = useState(null);
  useEffect(() => subscribeResumeAccount((account) => {
    setPrevious((report) => report?.account === account ? report : null);
  }), []);
  const resumes = useResumeStore((s) => s.resumes);
  const activeResumeId = useResumeStore((s) => s.activeResumeId);
  const setActiveResume = useResumeStore((s) => s.setActiveResume);
  const exists = !!(id && resumes[id]);

  useEffect(() => {
    if (exists && activeResumeId !== id) {
      setActiveResume(id);
    }
  }, [exists, activeResumeId, id, setActiveResume]);

  if (!exists) return <Navigate to="/resume-manager" replace />;
  if (activeResumeId !== id) return null;

  return (
    <>
      <ReviewContext.Provider value={{ previous: previous?.copyId === id ? previous : null, setPrevious }}>
        <ResumeWorkbenchPage />
      </ReviewContext.Provider>
      <Toaster
        position="top-center"
        richColors
        theme={document.documentElement.classList.contains("dark") ? "dark" : "light"}
      />
    </>
  );
}
