import { lazy, Suspense, type ReactNode } from "react";
import { BrowserRouter, Routes, Route, Navigate, useLocation } from "react-router-dom";
import { AuthProvider } from "./contexts/AuthContext";
import { TaskStatusProvider } from "./contexts/TaskStatusContext";
import useAuth from "./hooks/useAuth";
import Sidebar from "./components/Sidebar";
import TaskNotification from "./components/TaskNotification";
import ErrorBoundary from "./components/ErrorBoundary";
import Landing from "./pages/Landing";
import Login from "./pages/Login";
import Interview from "./pages/Interview";
import Review from "./pages/Review";
import History from "./pages/History";
import Profile from "./pages/Profile";
import Knowledge from "./pages/Knowledge";
import TopicDetail from "./pages/TopicDetail";
import Graph from "./pages/Graph";
import RecordingAnalysis from "./pages/RecordingAnalysis";
import Copilot from "./pages/Copilot";
import TopicDrill from "./pages/TopicDrill";
import DrillLearning from "./pages/DrillLearning";
import ResumeDrill from "./pages/ResumeDrill";
import MockInterview from "./pages/MockInterview";
import Settings from "./pages/Settings";
import Onboarding from "./pages/Onboarding";
import NotFound from "./pages/NotFound";
import PersonalAgent from "./pages/PersonalAgent";
import SyncAuthorize from './pages/SyncAuthorize';
import { safeReturnPath } from './lib/authSession';
import { Button } from './components/ui/button';

// 简历模块体量大(编辑器 + 9 套模板),按需加载避免拖慢首屏
const ResumeManager = lazy(() => import("./pages/ResumeManager"));
const ResumeEditor = lazy(() => import("./pages/ResumeEditor"));

function ProtectedRoute({ children }: { children: ReactNode }) {
  const { user, loading, error } = useAuth();
  if (loading) return null;
  if (error && !user) return <SessionVerificationNotice />;
  if (!user) return <Navigate to="/" replace />;
  return children;
}

function SessionVerificationNotice() {
  const { error, retry } = useAuth();
  return <div className="min-h-screen flex flex-col items-center justify-center gap-4 px-6">
    <p role="alert" className="text-text">{error}</p><Button onClick={retry}>重新验证</Button>
  </div>;
}

// Gate the app behind first-run provider setup: a user with no LLM/Embedding
// configured can't do anything useful, so funnel them through onboarding first.
function ProviderGate({ children }: { children: ReactNode }) {
  const { needsOnboarding } = useAuth();
  if (needsOnboarding) return <Onboarding />;
  return children;
}

function PublicHome() {
  const { user, loading, error } = useAuth();
  if (loading) return null;
  if (error && !user) return <SessionVerificationNotice />;
  if (user) return <Navigate to="/profile" replace />;
  return <Landing />;
}

function AuthPage() {
  const { user, loading, error } = useAuth();
  const location = useLocation(), query = new URLSearchParams(location.search);
  if (loading) return null;
  if (error && !user) return <SessionVerificationNotice />;
  if (user && query.get('reauth') !== '1') return <Navigate to={safeReturnPath(query.get('return'))} replace />;
  return <Login />;
}

function AppShell({ children }: { children: ReactNode }) {
  const { error } = useAuth();
  return (
    <div className="flex flex-col md:flex-row h-screen">
      <Sidebar />
      <main className="flex-1 overflow-y-auto flex flex-col">
        {error && <p role="alert" className="px-6 py-3 text-sm text-danger">{error}</p>}
        {children}
      </main>
    </div>
  );
}

function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<PublicHome />} />
      <Route path="/login" element={<AuthPage />} />
      <Route path="/sync/authorize" element={<SyncAuthorize />} />
      <Route
        path="/*"
        element={
          <ProtectedRoute>
            <ProviderGate>
            <AppShell>
              <Routes>
                <Route path="/interview/:sessionId" element={<Interview />} />
                <Route path="/review/:sessionId" element={<Review />} />
                <Route path="/history" element={<History />} />
                <Route path="/profile" element={<Profile />} />
                <Route path="/personal-agent" element={<PersonalAgent />} />
                <Route path="/profile/topic/:topic" element={<TopicDetail />} />
                <Route path="/knowledge" element={<Knowledge />} />
                <Route path="/graph" element={<Graph />} />
                <Route path="/recording" element={<RecordingAnalysis />} />
                <Route path="/mock-interview" element={<MockInterview />} />
                <Route
                  path="/job-prep"
                  element={<Navigate to="/mock-interview?mode=targeted" replace />}
                />
                <Route path="/copilot" element={<Copilot />} />
                <Route path="/topic-drill" element={<TopicDrill />} />
                <Route path="/topic-drill/resume" element={<ResumeDrill />} />
                <Route path="/topic-drill/learn/:sessionId" element={<DrillLearning />} />
                <Route
                  path="/resume-interview"
                  element={<Navigate to="/mock-interview?mode=live" replace />}
                />
                <Route
                  path="/resume-manager"
                  element={
                    <Suspense fallback={null}>
                      <ResumeManager />
                    </Suspense>
                  }
                />
                <Route
                  path="/resume-manager/:id"
                  element={
                    <Suspense fallback={null}>
                      <ResumeEditor />
                    </Suspense>
                  }
                />
                <Route path="/settings" element={<Settings />} />
                <Route path="*" element={<NotFound />} />
              </Routes>
            </AppShell>
            </ProviderGate>
          </ProtectedRoute>
        }
      />
    </Routes>
  );
}

function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <TaskStatusProvider>
          <ErrorBoundary>
            <AppRoutes />
            <TaskNotification />
          </ErrorBoundary>
        </TaskStatusProvider>
      </BrowserRouter>
    </AuthProvider>
  );
}

export default App;
