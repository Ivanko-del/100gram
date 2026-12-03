import { Component, ErrorInfo, ReactNode } from "react";

interface Props {
  children: ReactNode;
  /** Shown instead of the crashed subtree. Without it the boundary renders
   * the full-screen "something went wrong" page (the app's root boundary). */
  fallback?: ReactNode;
  /** When any of these change (by identity), a crashed boundary tries to
   * render its children again - e.g. a message that was fixed by an edit,
   * or a different chat opened in the same window. */
  resetKeys?: readonly unknown[];
  /** Short tag for the console log, to tell local boundaries apart. */
  label?: string;
}

interface State {
  error: Error | null;
}

function keysChanged(a: readonly unknown[] = [], b: readonly unknown[] = []): boolean {
  return a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
}

/** Catches render crashes. The root one is the last line of defence (a
 * readable screen with a reload button instead of a blank page); local ones
 * with a `fallback` keep one malformed chat / message / settings tab from
 * taking the whole app down. */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(this.props.label ? `UI crashed (${this.props.label}):` : "UI crashed:", error, info.componentStack);
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && keysChanged(prev.resetKeys, this.props.resetKeys)) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    return (
      <div className="auth-screen">
        <div className="auth-card">
          <div className="auth-logo">🥃</div>
          <h1>Щось пішло не так</h1>
          <p className="auth-subtitle">Застосунок натрапив на помилку. Спробуй перезавантажити.</p>
          <div className="auth-error">{String(this.state.error?.message ?? this.state.error)}</div>
          <button className="btn-primary" onClick={() => window.location.reload()}>
            Перезавантажити
          </button>
        </div>
      </div>
    );
  }
}
