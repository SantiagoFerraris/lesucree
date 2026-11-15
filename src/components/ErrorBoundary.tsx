import { Component, ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  isChunkError: boolean;
}

const isChunkLoadError = (error: Error): boolean => {
  const message = error?.message ?? '';
  return (
    message.includes('dynamically imported module') ||
    message.includes('Importing a module script failed')
  );
};

export default class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, isChunkError: false };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, isChunkError: isChunkLoadError(error) };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('ErrorBoundary caught:', error, info);
    // After a deploy, open tabs can fail to load old lazy chunks.
    // Reload once, guarded by a sessionStorage flag to avoid loops.
    if (isChunkLoadError(error)) {
      try {
        if (sessionStorage.getItem('chunk-reload') !== '1') {
          sessionStorage.setItem('chunk-reload', '1');
          window.location.reload();
        }
      } catch {
        window.location.reload();
      }
    }
  }

  handleRetry = () => {
    this.setState({ hasError: false, isChunkError: false });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-cream px-4">
          <div className="text-center max-w-md">
            <p className="text-5xl mb-4">😔</p>
            <h1 className="font-display text-2xl font-bold text-espresso">
              Ocurrió un error inesperado
            </h1>
            <p className="text-warm-gray mt-3">
              Lo sentimos, algo salió mal. Por favor intentá de nuevo.
            </p>
            <div className="mt-6 flex items-center justify-center gap-3">
              <button
                type="button"
                onClick={this.handleRetry}
                className="inline-block rounded-full bg-dusty-pink text-white px-8 py-3 text-sm font-semibold uppercase tracking-[0.08em] hover:bg-mauve transition-all active:scale-95"
              >
                Reintentar
              </button>
              <a
                href="/"
                className="inline-block rounded-full border border-dusty-pink text-dusty-pink px-8 py-3 text-sm font-semibold uppercase tracking-[0.08em] hover:bg-dusty-pink/10 transition-all active:scale-95"
              >
                Volver al inicio
              </a>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
