import { Component, type ErrorInfo, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { DataRepairModal } from './components/DataRepairModal'
import { DetachedViewerApp } from './components/DetachedViewerApp'
import { ProxyModal } from './components/ProxyModal'
import { postDataRepairShellMsg, postProxyWindowShellMsg, reportUiLog } from './bridge'
import { initFonts } from './font'
import { initUiTelemetry } from './telemetry'
import { initAppearance } from './theme'
import './styles.css'

interface BoundaryState {
  error: Error | null
}

class UiErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    reportUiLog('fatal', 'ui-react-crash', {
      message: error.message || String(error),
      stack: (error.stack || '').slice(0, 1800),
      componentStack: (info.componentStack || '').slice(0, 1200),
    })
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div
        style={{
          height: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 12,
          padding: 24,
          background: '#111318',
          color: '#e5e7eb',
          fontFamily: 'system-ui, sans-serif',
          textAlign: 'center',
        }}
      >
        <div style={{ fontSize: 16, fontWeight: 600 }}>界面遇到异常，错误日志已自动记录</div>
        <div
          style={{
            maxWidth: 560,
            padding: '10px 14px',
            borderRadius: 8,
            background: 'rgba(248, 113, 113, 0.12)',
            border: '1px solid rgba(248, 113, 113, 0.3)',
            color: '#fca5a5',
            fontSize: 12.5,
            wordBreak: 'break-word',
          }}
        >
          {this.state.error.message || String(this.state.error)}
        </div>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            padding: '7px 16px',
            borderRadius: 8,
            border: 'none',
            background: '#2563eb',
            color: '#fff',
            fontSize: 13,
            cursor: 'pointer',
          }}
        >
          重新加载界面
        </button>
      </div>
    )
  }
}

const pageMode = new URLSearchParams(window.location.search).get('mode')

initAppearance()
initFonts()
initUiTelemetry()
createRoot(document.getElementById('root')!).render(
  <UiErrorBoundary>
    {pageMode === 'viewer' ? (
      <DetachedViewerApp />
    ) : pageMode === 'data-repair' ? (
      <DataRepairModal detached onClose={() => postDataRepairShellMsg({ t: 'data-repair-close' })} />
    ) : pageMode === 'proxy' ? (
      <ProxyModal detached initialStatus={null} onClose={() => postProxyWindowShellMsg({ t: 'proxy-window-close' })} />
    ) : (
      <App />
    )}
  </UiErrorBoundary>,
)
