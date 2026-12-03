import { useEffect, useRef } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { useAuth } from "./context/AuthContext";
import { clearAllDrafts } from "./utils/drafts";
import Login from "./pages/Login";
import Register from "./pages/Register";
import ChatPage from "./pages/ChatPage";
import SettingsPage from "./pages/SettingsPage";
import JoinPage from "./pages/JoinPage";

// A logged-out visitor is sent to the login page remembering where they were
// headed (an invite link, say) and is brought back there once signed in.
function PrivateRoute({ children }: { children: JSX.Element }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <div className="fullscreen-loader">Завантаження 100 ГРАМ… 🥃</div>;
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  return children;
}

function PublicRoute({ children }: { children: JSX.Element }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <div className="fullscreen-loader">Завантаження 100 ГРАМ… 🥃</div>;
  if (user) return <Navigate to={(location.state as { from?: string } | null)?.from ?? "/"} replace />;
  return children;
}

/** Signing out (or switching account) wipes this device's unsent drafts, so
 * the next person on a shared device never sees them. Runs after the chat
 * window has unmounted and saved its last draft, so that one goes too. */
function useClearDraftsOnSignOut() {
  // keyed on the loaded profile (not the auth uid): the chat window - and
  // its composer's unmount save - goes away in the same render as `user`
  const { user } = useAuth();
  const uid = user?.id ?? null;
  const prevUid = useRef<string | null>(null);
  useEffect(() => {
    if (prevUid.current && prevUid.current !== uid) clearAllDrafts();
    prevUid.current = uid;
  }, [uid]);
}

export default function App() {
  useClearDraftsOnSignOut();
  return (
    <Routes>
      <Route
        path="/login"
        element={
          <PublicRoute>
            <Login />
          </PublicRoute>
        }
      />
      <Route
        path="/register"
        element={
          <PublicRoute>
            <Register />
          </PublicRoute>
        }
      />
      <Route
        path="/"
        element={
          <PrivateRoute>
            <ChatPage />
          </PrivateRoute>
        }
      />
      <Route
        path="/chat/:chatId"
        element={
          <PrivateRoute>
            <ChatPage />
          </PrivateRoute>
        }
      />
      <Route
        path="/join/:chatId"
        element={
          <PrivateRoute>
            <JoinPage />
          </PrivateRoute>
        }
      />
      <Route
        path="/settings"
        element={
          <PrivateRoute>
            <SettingsPage />
          </PrivateRoute>
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
