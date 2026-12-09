import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  RiAddLine,
  RiApps2Line,
  RiComputerLine,
  RiDeleteBinLine,
  RiEditLine,
  RiErrorWarningFill,
  RiExternalLinkLine,
  RiFileCopyLine,
  RiGlobalLine,
  RiInformationFill,
  RiMore2Fill,
  RiRefreshLine,
  RiSettings3Line,
  RiShieldCheckLine,
  RiTerminalBoxLine,
} from '@remixicon/react'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { getVersion } from '@tauri-apps/api/app'
import { check, type Update } from '@tauri-apps/plugin-updater'
import { api, isDesktop } from './api'
import { DEFAULT_CONFIG, type Config, type DiagnosticResult, type ProxyRoute, type Snapshot } from './types'
import {
  conflictingLocalIngressPort,
  getProjectHostname,
  getProjectUrls,
  isLocalHostname,
  isLocalProject,
  parseLocalAddress,
  parseProjectAddress,
} from './lib/projects'
import { NgrokPage } from './NgrokPage'
import type { ThemeMode } from './main'
import { Accordion, AccordionItem } from '@/components/base/accordion/accordion'
import { Chip } from '@/components/base/badges/chip'
import { Counter } from '@/components/base/badges/counter'
import { StatusDot } from '@/components/base/badges/status-dot'
import { Button } from '@/components/base/buttons/button'
import { Dropdown, DropdownDivider, DropdownItem, DropdownPopover, DropdownTrigger } from '@/components/base/dropdown/dropdown'
import { Input } from '@/components/base/input/input'
import { AlertDialog, Modal, ModalBody, ModalFooter, ModalHeader } from '@/components/base/modal/modal'
import { ProgressBar } from '@/components/base/progress/progress'
import { SearchField } from '@/components/base/search-field/search-field'
import { SegmentedControl, SegmentedControlItem } from '@/components/base/segmented-control/segmented-control'
import { Select, SelectItem } from '@/components/base/select/select'
import { SpinnerGlyph } from '@/components/base/spinner/spinner'
import { Switch } from '@/components/base/switch/switch'
import { SwitchCard } from '@/components/base/switch/switch-card'
import { Table, TableBody, TableCell, TableColumn, TableHeader, TableRow } from '@/components/base/table/table'
import { Tab, TabList, TabPanel, Tabs } from '@/components/base/tabs/tabs'
import { toast } from '@/components/base/toast/toast'
import { cx } from '@/utils/cx'

type Page = 'proxy' | 'devices' | 'ngrok'
type SettingsSection = 'general' | 'local' | 'network' | 'logs'

const settingsSections: { id: SettingsSection; label: string }[] = [
  { id: 'general', label: '通用' },
  { id: 'local', label: '本机' },
  { id: 'network', label: '网络' },
  { id: 'logs', label: '记录' },
]

const pages = [
  { id: 'proxy' as const, label: '项目', icon: RiApps2Line },
  { id: 'devices' as const, label: '其他设备', icon: RiComputerLine },
  { id: 'ngrok' as const, label: '公网分享', icon: RiGlobalLine },
]

const copyConfig = (config: Config): Config => ({ ...config, routes: config.routes.map(route => ({ ...route })) })
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
const displayTime = (timestamp: number) => new Date(timestamp * 1000).toLocaleTimeString('zh-CN', { hour12: false })
const numberFmt = new Intl.NumberFormat('zh-CN')

const localPortFields = [
  { field: 'localHttpPort', label: 'HTTP 端口' },
  { field: 'localHttpsPort', label: 'HTTPS 端口' },
] as const

type LocalPortField = typeof localPortFields[number]['field']
type SettingsError = { field: 'domain' | 'upstream' | 'ttl' | LocalPortField; message: string }

function parseStrictInt(text: string): { value: number | null; invalid: boolean } {
  const trimmed = text.trim()
  if (!trimmed) return { value: null, invalid: false }
  if (!/^-?\d+$/.test(trimmed)) return { value: null, invalid: true }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed)) return { value: null, invalid: true }
  return { value: parsed, invalid: false }
}

function BusySpinner({ className }: { className?: string }) {
  return <SpinnerGlyph size="sm" className={cx(className, 'text-current')} />
}

function InlineBanner({
  tone = 'info',
  title,
  description,
  actions,
}: {
  tone?: 'info' | 'error' | 'success'
  title: string
  description?: string
  actions?: ReactNode
}) {
  const Icon = tone === 'error' ? RiErrorWarningFill : RiInformationFill
  const iconWrap =
    tone === 'error'
      ? 'bg-notification-error-background text-notification-error-foreground'
      : tone === 'success'
        ? 'bg-notification-success-background text-notification-success-foreground'
        : 'bg-notification-information-background text-notification-information-foreground'

  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className="flex w-full flex-wrap items-center justify-between gap-2.5 rounded-xl border border-separator-border bg-background-primary-default px-3.5 py-2.5 shadow-card"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <span className={cx('flex size-8 shrink-0 items-center justify-center rounded-full', iconWrap)}>
          <Icon className="size-4" aria-hidden />
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-body-medium text-text-primary break-words">{title}</span>
          {description && <span className="text-body-regular text-text-secondary break-words">{description}</span>}
        </div>
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

export default function App({
  themeMode,
  onThemeChange,
}: {
  themeMode: ThemeMode
  onThemeChange: (mode: ThemeMode) => void
}) {
  const [page, setPage] = useState<Page>('proxy')
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [config, setConfig] = useState<Config>(() => copyConfig(DEFAULT_CONFIG))
  const [dirty, setDirty] = useState(false)
  const dirtyRef = useRef(false)
  const hadOverlay = useRef(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [connectionError, setConnectionError] = useState<string | null>(null)
  const [certificateTrustFailed, setCertificateTrustFailed] = useState(false)
  const [loaded, setLoaded] = useState(!isDesktop)
  const [diagnostic, setDiagnostic] = useState<DiagnosticResult | null>(null)
  const [appVersion, setAppVersion] = useState('')
  const [updaterAvailable, setUpdaterAvailable] = useState(false)
  const [availableUpdate, setAvailableUpdate] = useState<Update | null>(null)
  const [updateInstalled, setUpdateInstalled] = useState(false)
  const [updateStatus, setUpdateStatus] = useState('')
  const [updateError, setUpdateError] = useState<string | null>(null)
  const [updateProgress, setUpdateProgress] = useState<number | null>(null)
  const updateServicePending = useRef(false)
  const [hostname, setHostname] = useState(DEFAULT_CONFIG.domain)
  const [routeEditor, setRouteEditor] = useState<ProxyRoute | null>(null)
  const [localAddress, setLocalAddress] = useState('')
  const [projectAddress, setProjectAddress] = useState('')
  const projectAddressEdited = useRef(false)
  const [selectedProjectId, setSelectedProjectId] = useState('')
  const [routeError, setRouteError] = useState<{ field: 'url' | 'address' | 'name'; message: string } | null>(null)
  const [filter, setFilter] = useState('')
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general')
  const [settingsError, setSettingsError] = useState<SettingsError | null>(null)
  const ttlEntryError = useRef<string | null>(null)
  const portEntryErrors = useRef<Record<LocalPortField, string | null>>({ localHttpPort: null, localHttpsPort: null })
  const [ttlText, setTtlText] = useState(() => String(DEFAULT_CONFIG.ttl))
  const [portTexts, setPortTexts] = useState<Record<LocalPortField, string>>({
    localHttpPort: String(DEFAULT_CONFIG.localHttpPort),
    localHttpsPort: String(DEFAULT_CONFIG.localHttpsPort),
  })
  const [confirm, setConfirm] = useState<{ kind: 'uninstall' } | { kind: 'route'; route: ProxyRoute } | null>(null)
  const routeAddressRef = useRef<HTMLInputElement>(null)
  const settingsTitleId = useId()

  const running = snapshot?.service.running ?? false
  const lanRunning = snapshot?.service.lanRunning ?? false
  const localRunning = snapshot?.service.localRunning ?? false
  const localCertificateTrusted = snapshot?.localCertificateTrusted ?? false
  const serviceActive = snapshot?.serviceLoaded ?? false
  const network = snapshot?.network
  const currentPage = pages.find(item => item.id === page)!
  const currentConfig = snapshot?.config ?? DEFAULT_CONFIG
  const locked = Boolean(busy)

  const syncNumericTexts = useCallback((next: Config) => {
    setTtlText(next.ttl ? String(next.ttl) : '')
    setPortTexts({
      localHttpPort: next.localHttpPort ? String(next.localHttpPort) : '',
      localHttpsPort: next.localHttpsPort ? String(next.localHttpsPort) : '',
    })
    ttlEntryError.current = null
    portEntryErrors.current = { localHttpPort: null, localHttpsPort: null }
  }, [])

  const changeTheme = (value: string) => {
    if (value !== 'system' && value !== 'light' && value !== 'dark') return
    onThemeChange(value)
    try {
      if (value === 'system') localStorage.removeItem('dns-x-theme')
      else localStorage.setItem('dns-x-theme', value)
    } catch {
      toast.error('主题已切换，但无法保存。')
    }
  }

  useEffect(() => {
    if (!isDesktop) return
    void getCurrentWindow()
      .setTheme(themeMode === 'system' ? null : themeMode)
      .catch(error => {
        toast.error(`无法切换窗口主题：${errorText(error)}`, { id: 'window-theme' })
      })
  }, [themeMode])

  const refresh = useCallback(async () => {
    if (!isDesktop) return
    try {
      const next = await api.snapshot()
      setSnapshot(next)
      setConnectionError(null)
      if (!dirtyRef.current) {
        const nextCopy = copyConfig(next.config)
        setConfig(nextCopy)
        syncNumericTexts(nextCopy)
      }
    } catch (error) {
      setConnectionError(errorText(error))
    } finally {
      setLoaded(true)
    }
  }, [syncNumericTexts])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      void refresh()
    }, 4000)
    return () => window.clearInterval(timer)
  }, [refresh])

  useEffect(() => {
    if (!isDesktop) return
    const listener = listen<string>('tray-open', event => {
      if (event.payload === 'proxy') setPage('proxy')
      else if (event.payload === 'ngrok' || event.payload === 'ngrok-machine') setPage('ngrok')
    })
    return () => {
      void listener.then(unlisten => unlisten())
    }
  }, [])

  useEffect(() => {
    if (isDesktop) {
      void Promise.all([getVersion(), api.updaterAvailable()])
        .then(([version, available]) => {
          setAppVersion(version)
          setUpdaterAvailable(available)
        })
        .catch(error => setUpdateError(errorText(error)))
    }
  }, [])

  useEffect(
    () => () => {
      void availableUpdate?.close().catch(() => {})
    },
    [availableUpdate]
  )

  const routeEditorId = routeEditor?.id

  useEffect(() => {
    if (!routeEditorId) return
    const timer = window.setTimeout(() => routeAddressRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [routeEditorId])

  const change = (patch: Partial<Config>) => {
    setSettingsError(null)
    dirtyRef.current = true
    setDirty(true)
    setConfig(previous => ({ ...previous, ...patch }))
  }

  const action = async (label: string, work: () => Promise<void>, success?: string) => {
    if (busy) return
    setBusy(label)
    const toastId = toast(label, { id: 'service-action', status: 'information', duration: Infinity, dismissible: false })
    try {
      await work()
      await refresh()
      if (success) {
        toast.update(toastId, { title: success, status: 'success', duration: 2800, dismissible: true })
      } else {
        toast.dismiss(toastId)
      }
    } catch (error) {
      toast.update(toastId, { title: errorText(error), status: 'error', duration: 4500, dismissible: true })
    } finally {
      setBusy(null)
    }
  }

  const saved = () => {
    dirtyRef.current = false
    setDirty(false)
  }

  const checkForUpdates = () => {
    if (!updaterAvailable || updateInstalled) return
    return action('正在检查更新', async () => {
      setUpdateError(null)
      setUpdateStatus('')
      setAvailableUpdate(null)
      try {
        const update = await check({ timeout: 30000 })
        setAvailableUpdate(update)
        setUpdateStatus(update ? `发现新版本 ${update.version}` : '当前已是最新版本。')
      } catch (error) {
        setUpdateError(`检查更新失败：${errorText(error)}`)
        throw error
      }
    })
  }

  const installUpdate = () => {
    if (!updaterAvailable || !availableUpdate || dirty || !loaded || connectionError) return
    return action('正在更新应用', async () => {
      setUpdateError(null)
      let installed = updateInstalled
      try {
        if (!installed) {
          updateServicePending.current = serviceActive
          setUpdateStatus('正在下载更新')
          setUpdateProgress(null)
          let downloaded = 0
          let total = 0
          await availableUpdate.downloadAndInstall(
            event => {
              if (event.event === 'Started') total = event.data.contentLength ?? 0
              else if (event.event === 'Progress') {
                downloaded += event.data.chunkLength
                if (total > 0) setUpdateProgress(Math.min(100, Math.floor((downloaded / total) * 100)))
              } else {
                setUpdateStatus('正在校验并安装更新')
                setUpdateProgress(null)
              }
            },
            { timeout: 300000 }
          )
          installed = true
          setUpdateInstalled(true)
        }
        if (updateServicePending.current) {
          setUpdateStatus('正在更新共享服务，请完成 macOS 授权')
          await api.startService(currentConfig)
          updateServicePending.current = false
        }
        setUpdateStatus('更新已安装，正在重启应用')
        await api.restartApp()
      } catch (error) {
        setUpdateStatus('')
        setUpdateError(`${installed ? '新版应用已安装，请重试完成更新' : '更新失败，可重试'}：${errorText(error)}`)
        throw error
      }
    })
  }

  const validateSettings = () => {
    let error: SettingsError | null = null
    const invalidPort = localPortFields.find(({ field }) => {
      const port = config[field]
      return portEntryErrors.current[field] || !Number.isInteger(port) || port < 1 || port > 65535 || port === 53 || port === 80
    })
    const conflictingPort = conflictingLocalIngressPort(config)
    if (
      config.domain.length > 253 ||
      !config.domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !URL.canParse(`http://project.${config.domain}`)
    ) {
      error = {
        field: 'domain',
        message: '请填写有效的网址后缀，例如 dev.test；每段使用小写字母、数字或连字符，连字符不能放在首尾。',
      }
    } else if (isLocalHostname(config.domain) && config.routes.some(route => !route.hostname && route.subdomain === '*')) {
      error = { field: 'domain', message: '本机访问需要具体域名。请先移除默认项目，再选用 .localhost 后缀。' }
    } else if (!config.upstreamDns.trim()) {
      error = { field: 'upstream', message: '请填写 DNS 地址，例如 1.1.1.1。' }
    } else if (ttlEntryError.current || !Number.isInteger(config.ttl) || config.ttl < 5 || config.ttl > 300) {
      error = { field: 'ttl', message: '请填写 5 到 300 之间的整数秒数。' }
    } else if (invalidPort) {
      error = { field: invalidPort.field, message: '请填写 1 到 65535 之间的整数端口，53 和 80 用于局域网共享。' }
    } else if (config.localHttpPort === config.localHttpsPort) {
      error = { field: 'localHttpsPort', message: 'HTTP 和 HTTPS 入口需要使用不同的端口。' }
    } else if (conflictingPort !== undefined) {
      error = {
        field: conflictingPort === config.localHttpPort ? 'localHttpPort' : 'localHttpsPort',
        message: `端口 ${conflictingPort} 已被项目设为目标端口，请选择其他入口端口。`,
      }
    }
    if (!error) return true
    setSettingsError(error)
    setSettingsSection(localPortFields.some(({ field }) => field === error.field) ? 'local' : 'network')
    if (routeEditor) return false
    setSettingsOpen(true)
    return false
  }

  const save = () => {
    if (!validateSettings()) return
    return action(
      '正在保存配置',
      async () => {
        await api.saveConfig(config)
        saved()
      },
      running ? '已应用。' : '已保存。'
    )
  }

  const start = () => {
    if (!validateSettings()) return
    return action(
      '正在启动服务',
      async () => {
        await api.startService(config)
        saved()
      },
      '服务已启动。'
    )
  }

  const stop = () => action('正在停止服务', () => api.stopService(), '服务已停止。')

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      toast.success(`已复制 ${value}`)
    } catch {
      toast.error('无法访问剪贴板，请选择并复制地址。')
    }
  }

  const testDns = (name: string) =>
    action('正在检查解析', async () => {
      setDiagnostic(null)
      setDiagnostic(await api.diagnose(name.trim()))
    })

  const discard = () => {
    const nextCopy = copyConfig(snapshot?.config ?? DEFAULT_CONFIG)
    setConfig(nextCopy)
    syncNumericTexts(nextCopy)
    setRouteEditor(null)
    setSettingsError(null)
    saved()
  }

  const beginProject = (route?: ProxyRoute) => {
    if (!validateSettings()) return
    setSettingsError(null)
    setRouteEditor(route ? { ...route } : { id: crypto.randomUUID(), name: '', subdomain: '', port: 3000, enabled: true })
    setLocalAddress(route ? `http://localhost:${route.port}` : '')
    setProjectAddress(route ? (route.subdomain === '*' && !route.hostname ? '*' : getProjectUrls(route, config)[0]) : '')
    projectAddressEdited.current = false
    setRouteError(null)
  }

  const submitRoute = (event: FormEvent) => {
    event.preventDefault()
    if (!routeEditor || locked || !isDesktop || !loaded || connectionError) return
    const reject = (field: 'url' | 'address' | 'name', message: string) => {
      setRouteError({ field, message })
      document.getElementById(`route-${field}`)?.focus()
    }
    const target = parseLocalAddress(localAddress)
    if ('error' in target) {
      reject('address', target.error)
      return
    }
    if (!validateSettings()) return
    const address = parseProjectAddress(projectAddress, config)
    if ('error' in address) {
      reject('url', address.error)
      return
    }
    const candidate = { ...routeEditor, ...address, name: routeEditor.name.trim(), port: target.port, enabled: true }
    if (!projectAddressEdited.current && !routeEditor.hostname && address.hostname === `${routeEditor.subdomain}.${config.domain}`) {
      candidate.hostname = null
      candidate.subdomain = routeEditor.subdomain
    }
    const candidateHost = getProjectHostname(candidate, config)
    if (config.routes.some(route => route.id !== candidate.id && getProjectHostname(route, config) === candidateHost)) {
      reject('url', '这个访问网址已被其他项目使用，请换一个域名。')
      return
    }
    if (candidate.name.length > 80) {
      reject('name', '项目备注最多 80 个字符。')
      return
    }
    if (!candidate.name) candidate.name = candidate.subdomain === '*' ? '默认项目' : candidate.subdomain.slice(0, 80)
    const nextConfig = {
      ...config,
      proxyEnabled: true,
      routes: config.routes.some(route => route.id === candidate.id)
        ? config.routes.map(route => (route.id === candidate.id ? candidate : route))
        : [...config.routes, candidate],
    }
    const conflictingPort = conflictingLocalIngressPort(nextConfig)
    if (conflictingPort !== undefined) {
      if (conflictingPort === target.port) reject('address', `端口 ${conflictingPort} 已用作本机入口，请调整项目端口或设置中的入口端口。`)
      else reject('url', `已有项目使用端口 ${conflictingPort}，请先在设置中修改本机入口端口。`)
      return
    }
    void action(
      '正在保存并启用项目',
      async () => {
        await api.startService(nextConfig)
        setConfig(copyConfig(nextConfig))
        saved()
        setSelectedProjectId(candidate.id)
        setRouteEditor(null)
        setRouteError(null)
        setPage('proxy')
      },
      '已启用。'
    )
  }

  const updateRoute = (id: string, enabled: boolean) =>
    change({
      proxyEnabled: enabled || config.proxyEnabled,
      routes: config.routes.map(route => (route.id === id ? { ...route, enabled } : route)),
    })

  const filteredRoutes = config.routes.filter(route =>
    `${route.name} ${getProjectUrls(route, config).join(' ')} ${route.port}`.toLowerCase().includes(filter.toLowerCase())
  )
  const lanRoutes = currentConfig.routes.filter(route => !isLocalProject(route, currentConfig))
  const enabledCount = config.routes.filter(route => route.enabled).length
  const activeDomain = currentConfig.domain
  const project =
    currentConfig.routes.find(route => route.id === selectedProjectId) ??
    currentConfig.routes.find(route => route.enabled && route.subdomain !== '*') ??
    currentConfig.routes.find(route => route.enabled) ??
    currentConfig.routes[0]
  const projectUrl = project ? getProjectUrls(project, currentConfig)[0] : ''

  const enableProject = () => {
    if (!validateSettings()) return
    return action(
      '正在启用项目访问',
      async () => {
        const nextConfig = {
          ...config,
          proxyEnabled: true,
          routes: config.routes.map(route => (route.id === project?.id ? { ...route, enabled: true } : route)),
        }
        await api.startService(nextConfig)
        setConfig(copyConfig(nextConfig))
        saved()
      },
      '已启用。'
    )
  }

  const trustCertificate = (url?: string) =>
    action(
      '正在请求证书授权',
      async () => {
        try {
          await api.trustLocalCertificate()
          setCertificateTrustFailed(false)
        } catch (error) {
          setCertificateTrustFailed(true)
          throw error
        }
        if (url) await api.openUrl(url)
      },
      url ? undefined : '已信任本机 HTTPS 证书。'
    )

  const open = (url: string) => {
    const address = new URL(url)
    if (address.protocol === 'https:' && isLocalHostname(address.hostname) && !localCertificateTrusted) {
      return trustCertificate(url)
    }
    return action('正在打开浏览器', () => api.openUrl(url))
  }

  const certificateNotice = isDesktop && localRunning && !localCertificateTrusted && (
    <InlineBanner
      tone="info"
      title={certificateTrustFailed ? '请在钥匙串中把 LanDNS Local CA 的 SSL 设为始终信任' : 'HTTPS 尚未授权'}
      actions={
        <>
          <Button size="small" disabled={locked} onClick={() => { void trustCertificate() }}>
            授权
          </Button>
          {certificateTrustFailed && (
            <Button
              variant="secondary"
              size="small"
              disabled={locked}
              onClick={() => {
                void action('正在打开钥匙串访问', api.openLocalCertificate)
              }}
            >
              打开钥匙串
            </Button>
          )}
        </>
      }
    />
  )

  const openSettingsError = () => {
    if (!settingsError) return
    setSettingsSection(localPortFields.some(({ field }) => field === settingsError.field) ? 'local' : 'network')
    setSettingsOpen(true)
    setRouteEditor(null)
  }

  const closeSettings = () => {
    if (!locked) setSettingsOpen(false)
  }

  const selectSettings = (value: string) => {
    if (value === 'general' || value === 'local' || value === 'network' || value === 'logs') setSettingsSection(value)
  }

  const liveProjectPreview = useMemo(() => {
    if (!routeEditor || !projectAddress.trim()) return null
    const parsed = parseProjectAddress(projectAddress, config)
    if ('error' in parsed) return null
    const previewRoute: ProxyRoute = { ...routeEditor, ...parsed, enabled: true }
    const urls = getProjectUrls(previewRoute, config)
    const isLocal = isLocalProject(previewRoute, config)
    return { urls, isLocal }
  }, [routeEditor, projectAddress, config])

  useEffect(() => {
    setHostname(projectUrl ? new URL(projectUrl).hostname : activeDomain)
    setDiagnostic(null)
  }, [projectUrl, activeDomain])

  useEffect(() => {
    if (!settingsError || routeEditor || !settingsOpen) return
    const id = settingsError.field
    const timer = window.setTimeout(() => document.getElementById(id)?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [settingsError, routeEditor, settingsOpen, settingsSection])

  useEffect(() => {
    document.title = `${currentPage.label} · LanDNS`
  }, [currentPage.label])

  useEffect(() => {
    setRouteError(null)
  }, [routeEditor?.id])

  useEffect(() => {
    const overlayOpen = Boolean(confirm || routeEditor || settingsOpen)
    if (hadOverlay.current && !overlayOpen) {
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) document.querySelector<HTMLElement>('[role="main"]')?.focus()
      })
    }
    hadOverlay.current = overlayOpen
  }, [confirm, routeEditor, settingsOpen])

  const interfaceItems = [
    { id: '', label: '自动选择' },
    ...(snapshot?.interfaces.map(iface => ({
      id: iface.interfaceName,
      label: `${iface.interfaceName} · ${iface.ip}`,
    })) ?? []),
    ...(config.interfaceName && !snapshot?.interfaces.some(iface => iface.interfaceName === config.interfaceName)
      ? [{ id: config.interfaceName, label: `${config.interfaceName}（当前不可用）` }]
      : []),
  ]

  return (
    <>
      <div className="flex h-dvh w-full flex-col overflow-hidden bg-background-secondary-default md:flex-row">
        <aside
          aria-label="主导航"
          className="flex shrink-0 flex-row items-center justify-between gap-2 border-b border-separator-border bg-background-primary-default px-3 py-2 md:w-56 md:flex-col md:items-stretch md:gap-0 md:border-e md:border-b-0 md:p-0"
        >
          <div className="flex flex-row items-center gap-3 md:flex-1 md:flex-col md:items-stretch md:gap-0">
            <div className="flex items-center justify-between gap-2 md:h-13 md:shrink-0 md:border-b md:border-separator-border md:px-4">
              <div className="flex items-center gap-2">
                <img src="/logo.svg" alt="" width={24} height={24} className="shrink-0 rounded-md" />
                <span className="text-body-semibold text-text-primary">LanDNS</span>
              </div>
              {appVersion && <span className="hidden text-caption-1-medium text-text-tertiary tabular-nums md:inline">v{appVersion}</span>}
            </div>

            <nav aria-label="页面" className="flex flex-row items-center gap-1 md:flex-col md:items-stretch md:gap-0.5 md:p-2.5">
              {pages.map(({ id, label, icon: Icon }) => {
                const count = id === 'proxy' ? config.routes.length : id === 'devices' ? lanRoutes.length : 0
                const active = page === id
                return (
                  <button
                    key={id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setPage(id)}
                    className={cx(
                      'flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-body-medium transition-colors duration-150 outline-none',
                      'focus-visible:ring-2 focus-visible:ring-border-focus-ring',
                      active
                        ? 'bg-background-secondary-default text-text-primary shadow-2xs'
                        : 'text-text-secondary hover:bg-background-primary-hover hover:text-text-primary'
                    )}
                  >
                    <span className="flex items-center gap-2">
                      <Icon className="size-4 shrink-0" aria-hidden />
                      <span>{label}</span>
                    </span>
                    {count > 0 && <Counter color={active ? 'primary' : 'neutral'}>{count}</Counter>}
                  </button>
                )
              })}
            </nav>
          </div>

          <div className="flex flex-row items-center gap-2 md:flex-col md:items-stretch md:gap-2 md:border-t md:border-separator-border md:p-2.5">
            <div
              className={cx(
                'flex items-center gap-2 rounded-xl px-2.5 py-1.5 transition-colors duration-150 md:flex-col md:items-stretch md:p-2.5',
                running
                  ? 'bg-calendar-event-emerald-background text-calendar-event-emerald-title'
                  : 'bg-calendar-event-blue-background text-calendar-event-blue-title'
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2">
                  <StatusDot color={running ? 'green' : 'yellow'} halo={false} />
                  <span className="truncate text-body-2-medium">{running ? '运行中' : '未启动'}</span>
                </span>
                {network?.ip && (
                  <span
                    className={cx(
                      'hidden truncate font-mono text-caption-1-medium tabular-nums md:inline',
                      running ? 'text-calendar-event-emerald-time' : 'text-calendar-event-blue-time'
                    )}
                  >
                    {network.ip}
                  </span>
                )}
              </div>
              <Button
                variant={serviceActive ? 'secondary' : 'primary'}
                size="small"
                className="md:w-full"
                disabled={!isDesktop || !loaded || locked || Boolean(connectionError)}
                leadingIcon={busy === '正在启动服务' || busy === '正在停止服务' ? BusySpinner : undefined}
                onClick={() => {
                  void (serviceActive ? stop() : start())
                }}
              >
                {serviceActive ? '停止服务' : '启动服务'}
              </Button>
            </div>

            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className={cx(
                'flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-body-medium transition-colors duration-150 outline-none',
                'focus-visible:ring-2 focus-visible:ring-border-focus-ring',
                settingsOpen
                  ? 'bg-background-secondary-default text-text-primary shadow-2xs'
                  : 'text-text-secondary hover:bg-background-primary-hover hover:text-text-primary'
              )}
            >
              <RiSettings3Line className="size-4 shrink-0" aria-hidden />
              <span>设置</span>
            </button>
          </div>
        </aside>

        <main role="main" tabIndex={-1} className="flex min-w-0 flex-1 flex-col overflow-hidden outline-none">
          <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-separator-border bg-background-primary-default px-4">
            <h1 className="text-headline-semibold text-text-primary">{currentPage.label}</h1>
            <div className="flex flex-wrap items-center gap-2">
              {page === 'proxy' && config.routes.length > 0 && (
                <Button
                  variant="primary"
                  size="small"
                  leadingIcon={RiAddLine}
                  disabled={locked || !loaded}
                  onClick={() => beginProject()}
                >
                  添加项目
                </Button>
              )}
            </div>
          </header>

          <div className="flex-1 overflow-y-auto p-4">
            <div className="flex w-full flex-col gap-3">
              {!isDesktop && <InlineBanner tone="info" title="请打开 LanDNS 桌面应用。" />}
              {connectionError && (
                <InlineBanner
                  tone="error"
                  title="暂时无法连接桌面服务"
                  description={connectionError}
                  actions={
                    <Button variant="secondary" size="small" disabled={locked} onClick={() => { void refresh() }}>
                      重试
                    </Button>
                  }
                />
              )}
              {snapshot?.service.lastError && <InlineBanner tone="error" title={snapshot.service.lastError} />}
              {snapshot?.service.localError && snapshot.service.localError !== snapshot.service.lastError && (
                <InlineBanner tone="error" title={snapshot.service.localError} />
              )}

              {page === 'proxy' && (
                <div className="flex w-full flex-col gap-3">
                  <div className="grid w-full grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="flex flex-col justify-between gap-1 rounded-xl border border-separator-border bg-background-primary-default px-3.5 py-2.5 shadow-card">
                      <span className="text-caption-1-medium text-text-secondary">局域网 IP</span>
                      <div className="flex min-h-6 items-center justify-between gap-2">
                        <span className="font-mono text-body-medium text-text-primary tabular-nums">
                          {network?.ip ?? '未检测到'}
                        </span>
                        {network?.ip && (
                          <Button
                            variant="ghost"
                            size="xs"
                            iconOnly
                            leadingIcon={RiFileCopyLine}
                            aria-label="复制局域网 IP"
                            onClick={() => {
                              void copy(network.ip)
                            }}
                          />
                        )}
                      </div>
                    </div>

                    <div className="flex flex-col justify-between gap-1 rounded-xl border border-separator-border bg-background-primary-default px-3.5 py-2.5 shadow-card">
                      <span className="text-caption-1-medium text-text-secondary">局域网转发</span>
                      <div className="flex min-h-6 items-center">
                        <span className="font-mono text-body-medium text-text-primary tabular-nums">
                          {lanRunning ? ':53 / :80' : '未启动'}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-col justify-between gap-1 rounded-xl border border-separator-border bg-background-primary-default px-3.5 py-2.5 shadow-card">
                      <span className="text-caption-1-medium text-text-secondary">本机入口</span>
                      <div className="flex min-h-6 items-center">
                        <span className="font-mono text-body-medium text-text-primary tabular-nums">
                          {localRunning ? `:${currentConfig.localHttpPort} / :${currentConfig.localHttpsPort}` : '未启动'}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-col justify-between gap-1 rounded-xl border border-separator-border bg-background-primary-default px-3.5 py-2.5 shadow-card">
                      <span className="text-caption-1-medium text-text-secondary">默认后缀</span>
                      <div className="flex min-h-6 items-center justify-between gap-2">
                        <span className="truncate font-mono text-body-medium text-text-primary">{config.domain}</span>
                        <Button
                          variant="ghost"
                          size="xs"
                          iconOnly
                          leadingIcon={RiSettings3Line}
                          aria-label="前往设置修改网址后缀"
                          onClick={() => {
                            setSettingsSection('network')
                            setSettingsOpen(true)
                          }}
                        />
                      </div>
                    </div>
                  </div>

                  {certificateNotice}

                  {!currentConfig.proxyEnabled && currentConfig.routes.length > 0 && (
                    <InlineBanner
                      tone="info"
                      title="项目网址未启用"
                      actions={
                        <Button
                          size="small"
                          disabled={!isDesktop || !loaded || locked || dirty || Boolean(connectionError)}
                          onClick={() => {
                            void enableProject()
                          }}
                        >
                          启用
                        </Button>
                      }
                    />
                  )}

                  {config.routes.length === 0 ? (
                    <div className="flex w-full flex-col items-center justify-center gap-3 rounded-xl border border-separator-border bg-background-primary-default p-8 text-center shadow-card">
                      <div className="flex size-12 items-center justify-center rounded-full bg-background-secondary-default text-foreground-icon-secondary">
                        <RiApps2Line className="size-6" aria-hidden />
                      </div>
                      <p className="text-headline-medium text-text-primary">还没有项目</p>
                      <Button
                        leadingIcon={RiAddLine}
                        disabled={locked || !loaded}
                        onClick={() => beginProject()}
                      >
                        添加项目
                      </Button>
                    </div>
                  ) : (
                    <div className="flex w-full flex-col overflow-hidden rounded-xl border border-separator-border bg-background-primary-default shadow-card">
                      {config.routes.length > 1 && (
                        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                          <div className="w-full sm:w-64">
                            <SearchField
                              size="small"
                              aria-label="搜索项目"
                              placeholder="搜索"
                              value={filter}
                              onChange={setFilter}
                            />
                          </div>
                          <span className="text-body-2-medium text-text-secondary tabular-nums">
                            {enabledCount} / {config.routes.length} 已启用
                          </span>
                        </div>
                      )}

                      {filteredRoutes.length === 0 ? (
                        <div className="flex flex-col items-center justify-center gap-1 border-t border-separator-border p-8 text-center">
                          <p className="text-body-medium text-text-primary">没有匹配的项目</p>
                        </div>
                      ) : (
                        <Table aria-label="项目">
                          <TableHeader>
                            <TableColumn isRowHeader className="w-[18%]">项目</TableColumn>
                            <TableColumn>访问网址</TableColumn>
                            <TableColumn className="w-[148px]">本地</TableColumn>
                            <TableColumn className="w-[84px] text-center">启用</TableColumn>
                            <TableColumn className="w-[148px] text-end">操作</TableColumn>
                          </TableHeader>
                          <TableBody>
                            {filteredRoutes.map(route => {
                              const name = route.name || (route.subdomain === '*' ? '默认项目' : route.subdomain)
                              const urls = getProjectUrls(route, config)
                              const local = urls.length === 2
                              const canOpen =
                                isDesktop &&
                                (local ? localRunning : lanRunning) &&
                                config.proxyEnabled &&
                                route.enabled &&
                                !dirty &&
                                !locked
                              const preferred = local && localCertificateTrusted ? urls[1] : urls[0]

                              return (
                                <TableRow key={route.id} id={route.id}>
                                  <TableCell>
                                    <span className="font-medium text-text-primary">{name}</span>
                                  </TableCell>
                                  <TableCell>
                                    <div className="flex flex-col gap-1">
                                      {urls.map(url => (
                                        <div key={url} className="flex items-center gap-1.5">
                                          <span className="font-mono text-body-2-regular text-text-primary break-all">{url}</span>
                                          <Button
                                            variant="ghost"
                                            size="xs"
                                            iconOnly
                                            leadingIcon={RiFileCopyLine}
                                            aria-label={`复制 ${url}`}
                                            onClick={() => {
                                              void copy(url)
                                            }}
                                          />
                                        </div>
                                      ))}
                                    </div>
                                  </TableCell>
                                  <TableCell>
                                    <span className="font-mono text-body-2-regular text-text-secondary whitespace-nowrap">
                                      localhost:{route.port}
                                    </span>
                                  </TableCell>
                                  <TableCell className="text-center">
                                    <div className="flex justify-center">
                                      <Switch
                                        size="sm"
                                        aria-label={`启用 ${name}`}
                                        isSelected={route.enabled}
                                        isDisabled={locked}
                                        onChange={value => updateRoute(route.id, value)}
                                      />
                                    </div>
                                  </TableCell>
                                  <TableCell className="text-end">
                                    <div className="inline-flex items-center justify-end gap-1.5">
                                      <Button
                                        variant="secondary"
                                        size="small"
                                        leadingIcon={RiExternalLinkLine}
                                        disabled={!canOpen}
                                        onClick={() => {
                                          void open(preferred)
                                        }}
                                      >
                                        打开
                                      </Button>
                                      <Dropdown
                                        isOpen={openMenuId === route.id}
                                        onOpenChange={openState => setOpenMenuId(openState ? route.id : null)}
                                      >
                                        <DropdownTrigger
                                          aria-label={`${name} 的更多操作`}
                                          className="inline-flex size-8 items-center justify-center rounded-lg border border-border-button-default bg-background-primary-default text-text-secondary hover:bg-background-primary-hover hover:text-text-primary"
                                        >
                                          <RiMore2Fill className="size-4" aria-hidden />
                                        </DropdownTrigger>
                                        <DropdownPopover aria-label={`${name} 操作`} placement="bottom end" variant="compact">
                                          {local ? (
                                            <>
                                              <DropdownItem
                                                onSelect={() => {
                                                  setOpenMenuId(null)
                                                  if (canOpen) void open(urls[0])
                                                }}
                                                className={!canOpen ? 'pointer-events-none opacity-50' : undefined}
                                              >
                                                <RiExternalLinkLine className="size-4 shrink-0" aria-hidden />
                                                <span>打开 HTTP</span>
                                              </DropdownItem>
                                              <DropdownItem
                                                onSelect={() => {
                                                  setOpenMenuId(null)
                                                  if (canOpen) void open(urls[1])
                                                }}
                                                className={!canOpen ? 'pointer-events-none opacity-50' : undefined}
                                              >
                                                <RiExternalLinkLine className="size-4 shrink-0" aria-hidden />
                                                <span>打开 HTTPS</span>
                                              </DropdownItem>
                                              <DropdownItem
                                                onSelect={() => {
                                                  setOpenMenuId(null)
                                                  void copy(urls[0])
                                                }}
                                              >
                                                <RiFileCopyLine className="size-4 shrink-0" aria-hidden />
                                                <span>复制 HTTP</span>
                                              </DropdownItem>
                                              <DropdownItem
                                                onSelect={() => {
                                                  setOpenMenuId(null)
                                                  void copy(urls[1])
                                                }}
                                              >
                                                <RiFileCopyLine className="size-4 shrink-0" aria-hidden />
                                                <span>复制 HTTPS</span>
                                              </DropdownItem>
                                            </>
                                          ) : (
                                            <DropdownItem
                                              onSelect={() => {
                                                setOpenMenuId(null)
                                                void copy(urls[0])
                                              }}
                                            >
                                              <RiFileCopyLine className="size-4 shrink-0" aria-hidden />
                                              <span>复制网址</span>
                                            </DropdownItem>
                                          )}
                                          <DropdownItem
                                            onSelect={() => {
                                              setOpenMenuId(null)
                                              if (!locked) beginProject(route)
                                            }}
                                            className={locked ? 'pointer-events-none opacity-50' : undefined}
                                          >
                                            <RiEditLine className="size-4 shrink-0" aria-hidden />
                                            <span>编辑</span>
                                          </DropdownItem>
                                          <DropdownDivider />
                                          <DropdownItem
                                            onSelect={() => {
                                              setOpenMenuId(null)
                                              if (!locked) setConfirm({ kind: 'route', route })
                                            }}
                                            className={cx('text-text-destructive', locked && 'pointer-events-none opacity-50')}
                                          >
                                            <RiDeleteBinLine className="size-4 shrink-0" aria-hidden />
                                            <span>移除</span>
                                          </DropdownItem>
                                        </DropdownPopover>
                                      </Dropdown>
                                    </div>
                                  </TableCell>
                                </TableRow>
                              )
                            })}
                          </TableBody>
                        </Table>
                      )}
                    </div>
                  )}
                </div>
              )}

              {page === 'ngrok' && (
                <NgrokPage
                  desktop={isDesktop}
                  disabled={!isDesktop || !loaded || locked || Boolean(connectionError)}
                  busy={busy}
                  routes={config.routes}
                  run={action}
                />
              )}

              {page === 'devices' && (
                lanRoutes.length === 0 ? (
                  <div className="flex w-full flex-col items-center justify-center gap-3 rounded-xl border border-separator-border bg-background-primary-default p-8 text-center shadow-card">
                    <div className="flex size-12 items-center justify-center rounded-full bg-background-secondary-default text-foreground-icon-secondary">
                      <RiComputerLine className="size-6" aria-hidden />
                    </div>
                    <p className="text-headline-medium text-text-primary">还没有局域网项目</p>
                    <Button
                      leadingIcon={RiAddLine}
                      disabled={locked || !loaded}
                      onClick={() => beginProject()}
                    >
                      添加项目
                    </Button>
                  </div>
                ) : (
                  <div className="flex w-full flex-col gap-3">
                    <div className="flex w-full flex-wrap items-center justify-between gap-3 rounded-xl border border-separator-border bg-background-primary-default px-4 py-3 shadow-card">
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center gap-2.5">
                          <span className="text-body-2-medium text-text-secondary">DNS</span>
                          <span className="font-mono text-headline-semibold text-text-primary tabular-nums">
                            {network?.ip ?? '等待地址'}
                          </span>
                        </div>
                        <span className="text-body-regular text-text-secondary">在其他设备的 Wi-Fi 设置中，把 DNS 改为这个地址。</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          variant="secondary"
                          size="small"
                          leadingIcon={RiFileCopyLine}
                          disabled={!network}
                          onClick={() => {
                            if (network) void copy(network.ip)
                          }}
                        >
                          复制
                        </Button>
                        {!serviceActive && (
                          <Button
                            size="small"
                            disabled={!isDesktop || locked || !loaded || Boolean(connectionError)}
                            leadingIcon={busy === '正在启动服务' ? BusySpinner : undefined}
                            onClick={() => {
                              void start()
                            }}
                          >
                            启动服务
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="w-full overflow-hidden rounded-xl border border-separator-border bg-background-primary-default shadow-card">
                      <Table aria-label="局域网项目">
                        <TableHeader>
                          <TableColumn isRowHeader className="w-[28%]">项目</TableColumn>
                          <TableColumn>网址</TableColumn>
                          <TableColumn className="w-[112px] text-end">操作</TableColumn>
                        </TableHeader>
                        <TableBody>
                          {lanRoutes.map(route => {
                            const url = getProjectUrls(route, currentConfig)[0]
                            const name = route.name || (route.subdomain === '*' ? '默认项目' : route.subdomain)
                            return (
                              <TableRow key={route.id} id={route.id}>
                                <TableCell>
                                  <span className="font-medium text-text-primary">{name}</span>
                                </TableCell>
                                <TableCell>
                                  <span className="font-mono text-body-2-regular text-text-primary break-all">{url}</span>
                                </TableCell>
                                <TableCell className="text-end">
                                  <Button
                                    variant="secondary"
                                    size="small"
                                    leadingIcon={RiFileCopyLine}
                                    onClick={() => {
                                      void copy(url)
                                    }}
                                  >
                                    复制
                                  </Button>
                                </TableCell>
                              </TableRow>
                            )
                          })}
                        </TableBody>
                      </Table>
                    </div>

                    <Accordion variant="separated" className="w-full">
                      <AccordionItem id="router" title="路由器">
                        <p>在路由器的 DHCP 里把 DNS 设为这个地址，并为这台 Mac 保留 IP。</p>
                      </AccordionItem>
                      <AccordionItem id="troubleshoot" title="打不开">
                        <div className="flex flex-col gap-1.5">
                          <p>先确认 localhost 能打开。</p>
                          <p>Mac 的 IP 变了之后，把设备的 DNS 改成新地址。</p>
                          <p>访客网络、VPN 或浏览器的安全 DNS 会阻止访问。</p>
                          <p>开发服务器若限制域名，把项目域名加入白名单。</p>
                        </div>
                      </AccordionItem>
                    </Accordion>
                  </div>
                )
              )}
            </div>
          </div>

          {!settingsOpen && dirty && !busy && (
            <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-separator-border bg-background-primary-default px-4 py-2.5">
              <span role="status" className="text-body-medium text-text-primary">有未保存的更改</span>
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="small" onClick={discard}>放弃更改</Button>
                <Button
                  size="small"
                  disabled={!isDesktop || Boolean(connectionError)}
                  onClick={() => {
                    void save()
                  }}
                >
                  {running ? '保存并应用' : '保存'}
                </Button>
              </div>
            </footer>
          )}
        </main>
      </div>

      {/* Settings Modal */}
      <Modal
        isOpen={settingsOpen}
        onOpenChange={next => {
          if (!next) closeSettings()
        }}
        isDismissable={!locked}
        isKeyboardDismissDisabled={locked}
        size="xl"
        className="h-[min(660px,calc(100dvh-3rem))]"
      >
        <Tabs
          selectedKey={settingsSection}
          onSelectionChange={key => selectSettings(String(key))}
          className="flex min-h-0 flex-1 flex-col gap-2"
        >
          <ModalHeader title={<span id={settingsTitleId}>设置</span>} closeLabel="关闭" />
          <div className="shrink-0 px-4">
            <TabList aria-label="设置分类">
              {settingsSections.map(section => (
                <Tab key={section.id} id={section.id}>
                  {section.label}
                </Tab>
              ))}
            </TabList>
          </div>
          <ModalBody>

            <TabPanel id="general" className="flex flex-col gap-3 pt-1">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-separator-border bg-background-primary-default p-3.5">
                <span className="text-body-medium text-text-primary">主题</span>
                <SegmentedControl
                  aria-label="主题"
                  selectedKeys={new Set([themeMode])}
                  onSelectionChange={keys => {
                    const first = [...keys][0]
                    if (first) changeTheme(String(first))
                  }}
                >
                  <SegmentedControlItem id="system">跟随系统</SegmentedControlItem>
                  <SegmentedControlItem id="light">浅色</SegmentedControlItem>
                  <SegmentedControlItem id="dark">深色</SegmentedControlItem>
                </SegmentedControl>
              </div>

              <div className="flex flex-col gap-2.5 rounded-xl border border-separator-border bg-background-primary-default p-3.5">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-body-medium text-text-primary">更新</span>
                  <Button
                    variant="secondary"
                    size="small"
                    leadingIcon={busy === '正在检查更新' ? BusySpinner : RiRefreshLine}
                    disabled={!updaterAvailable || locked || updateInstalled}
                    onClick={() => {
                      void checkForUpdates()
                    }}
                  >
                    检查更新
                  </Button>
                </div>
                <span className="text-body-regular text-text-secondary">
                  {appVersion ? `v${appVersion}` : isDesktop ? '读取中' : '桌面应用中可用'}
                </span>
                {isDesktop && appVersion && !updaterAvailable && (
                  <span className="text-body-2-regular text-text-tertiary">打包版可检查更新</span>
                )}
                {updateStatus && busy !== '正在更新应用' && (
                  <span role="status" className="text-body-regular text-text-primary">{updateStatus}</span>
                )}
                {busy === '正在更新应用' && (
                  <ProgressBar
                    label={updateStatus || '正在更新'}
                    value={updateProgress ?? 0}
                    isIndeterminate={updateProgress === null}
                  />
                )}
                {updateError && <InlineBanner tone="error" title={updateError} />}
                {availableUpdate?.body && (
                  <Accordion variant="divided">
                    <AccordionItem id="release-notes" title="更新说明">
                      <p className="whitespace-pre-wrap">{availableUpdate.body}</p>
                    </AccordionItem>
                  </Accordion>
                )}
                {availableUpdate && dirty && <span className="text-body-2-regular text-text-secondary">先保存更改，再安装更新。</span>}
                {availableUpdate && (
                  <div className="flex justify-end">
                    <Button
                      size="small"
                      disabled={!updaterAvailable || locked || dirty || !loaded || Boolean(connectionError)}
                      leadingIcon={busy === '正在更新应用' ? BusySpinner : undefined}
                      onClick={() => {
                        void installUpdate()
                      }}
                    >
                      {updateInstalled ? '完成更新并重启' : `安装 v${availableUpdate.version}`}
                    </Button>
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-2.5 rounded-xl border border-separator-border bg-background-primary-default p-3.5">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-body-medium text-text-primary">服务</span>
                  <Chip color={snapshot?.installed ? 'lime' : 'neutral'}>
                    {snapshot?.installed ? '已安装' : '未安装'}
                  </Chip>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-body-regular text-text-secondary">系统共享服务</span>
                  <Button
                    variant="danger"
                    size="small"
                    disabled={!isDesktop || !snapshot?.installed || locked}
                    onClick={() => setConfirm({ kind: 'uninstall' })}
                  >
                    卸载服务
                  </Button>
                </div>
                {serviceActive && appVersion && snapshot?.service.version !== appVersion && !updateInstalled && (
                  <InlineBanner
                    tone="info"
                    title="共享服务需要更新"
                    actions={
                      <Button
                        size="small"
                        disabled={locked || dirty || Boolean(connectionError)}
                        onClick={() => {
                          void action('正在更新共享服务', () => api.startService(currentConfig), '共享服务已更新。')
                        }}
                      >
                        更新
                      </Button>
                    }
                  />
                )}
              </div>
            </TabPanel>

            <TabPanel id="local" className="flex flex-col gap-3 pt-1">
              {certificateNotice}
              {localRunning && localCertificateTrusted && (
                <div className="flex items-center gap-2">
                  <Chip color="lime" className="gap-1.5">
                    <RiShieldCheckLine className="size-4" aria-hidden />
                    <span>证书已信任</span>
                  </Chip>
                </div>
              )}
              <div className="rounded-xl border border-separator-border bg-background-primary-default p-3.5">
                <form
                  aria-label="本机端口"
                  onSubmit={event => {
                    event.preventDefault()
                    void save()
                  }}
                >
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {localPortFields.map(({ field, label }) => (
                      <Input
                        key={field}
                        id={field}
                        name={field}
                        label={label}
                        isRequired
                        inputMode="numeric"
                        isDisabled={locked}
                        value={portTexts[field]}
                        isInvalid={settingsError?.field === field}
                        errorMessage={settingsError?.field === field ? settingsError.message : undefined}
                        onChange={text => {
                          setPortTexts(prev => ({ ...prev, [field]: text }))
                          const parsed = parseStrictInt(text)
                          portEntryErrors.current[field] = parsed.invalid ? 'invalid' : null
                          change({ [field]: parsed.value ?? 0 })
                        }}
                      />
                    ))}
                  </div>
                </form>
              </div>
            </TabPanel>

            <TabPanel id="network" className="flex flex-col gap-3 pt-1">
              <div className="grid grid-cols-1 gap-2.5 rounded-xl border border-separator-border bg-background-primary-default p-3.5 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <span className="text-body-2-medium text-text-secondary">局域网地址</span>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-body-medium text-text-primary">{network?.ip ?? '未检测到'}</span>
                    {network && (
                      <Button
                        variant="ghost"
                        size="xs"
                        iconOnly
                        leadingIcon={RiFileCopyLine}
                        aria-label="复制局域网 IP"
                        onClick={() => {
                          void copy(network.ip)
                        }}
                      />
                    )}
                  </div>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-body-2-medium text-text-secondary">网络接口</span>
                  <span className="text-body-medium text-text-primary">
                    {network?.interfaceName ?? '—'} · {currentConfig.interfaceName ? '手动' : '自动'}
                  </span>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-body-2-medium text-text-secondary">局域网 DNS / 转发</span>
                  <span className="font-mono text-body-medium text-text-primary">
                    {lanRunning ? '已启动 :53' : '未启动'} ·{' '}
                    {currentConfig.proxyEnabled && lanRunning
                      ? `${lanRoutes.filter(route => route.enabled).length} 个项目 :80`
                      : '未启用'}
                  </span>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-body-2-medium text-text-secondary">请求</span>
                  <span className="font-mono text-body-medium text-text-primary tabular-nums">
                    {snapshot ? numberFmt.format(snapshot.service.dnsQueries) : '—'} DNS ·{' '}
                    {snapshot ? numberFmt.format(snapshot.service.proxyRequests) : '—'} HTTP
                  </span>
                </div>
              </div>

              <div className="flex flex-col gap-2.5 rounded-xl border border-separator-border bg-background-primary-default p-3.5">
                <form
                  aria-label="域名检测"
                  className="flex items-end gap-2.5"
                  onSubmit={event => {
                    event.preventDefault()
                    if (!isDesktop || !running || locked) return
                    if (!hostname.trim()) {
                      document.getElementById('diagnostic-hostname')?.focus()
                      toast.error('请填写要检测的域名。')
                      return
                    }
                    void testDns(hostname)
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <Input
                      id="diagnostic-hostname"
                      name="hostname"
                      label="检测域名"
                      isRequired
                      autoCorrect="off"
                      spellCheck="false"
                      value={hostname}
                      onChange={setHostname}
                      placeholder={activeDomain}
                      isDisabled={locked}
                    />
                  </div>
                  <Button
                    type="submit"
                    variant="secondary"
                    disabled={!isDesktop || !running || locked}
                    leadingIcon={busy === '正在检查解析' ? BusySpinner : undefined}
                  >
                    检测
                  </Button>
                </form>
                {diagnostic ? (
                  <InlineBanner
                    tone={diagnostic.ok ? 'success' : 'error'}
                    title={diagnostic.ok ? '检测通过' : '检测未通过'}
                    description={`${diagnostic.message}${diagnostic.resolvedIp ? ` · ${diagnostic.resolvedIp}` : ''} · ${diagnostic.elapsedMs} ms`}
                  />
                ) : (
                  !running && <span className="text-body-2-regular text-text-tertiary">启动服务后可检测</span>
                )}
              </div>

              <div className="rounded-xl border border-separator-border bg-background-primary-default p-3.5">
                <form
                  id="settings-form"
                  aria-label="网络"
                  className="flex flex-col gap-3"
                  onSubmit={event => {
                    event.preventDefault()
                    void save()
                  }}
                >
                  <Input
                    id="domain"
                    name="domain"
                    label="网址后缀"
                    isRequired
                    autoCorrect="off"
                    spellCheck="false"
                    value={config.domain}
                    onChange={value => change({ domain: value.toLowerCase() })}
                    placeholder="dev.home.arpa"
                    isDisabled={locked}
                    isInvalid={settingsError?.field === 'domain'}
                    errorMessage={settingsError?.field === 'domain' ? settingsError.message : undefined}
                  />

                  <SwitchCard
                    id="proxy-enabled"
                    title="转发项目网址"
                    isSelected={config.proxyEnabled}
                    onChange={value => change({ proxyEnabled: value })}
                    isDisabled={locked}
                  />

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Input
                      id="upstream"
                      name="upstreamDns"
                      label="普通网站 DNS"
                      isRequired
                      autoCorrect="off"
                      inputMode="decimal"
                      spellCheck="false"
                      value={config.upstreamDns}
                      onChange={value => change({ upstreamDns: value })}
                      placeholder="1.1.1.1"
                      isDisabled={locked}
                      isInvalid={settingsError?.field === 'upstream'}
                      errorMessage={settingsError?.field === 'upstream' ? settingsError.message : undefined}
                    />
                    <Input
                      id="ttl"
                      name="ttl"
                      label="缓存时间（秒）"
                      isRequired
                      inputMode="numeric"
                      value={ttlText}
                      onChange={text => {
                        setTtlText(text)
                        const parsed = parseStrictInt(text)
                        ttlEntryError.current = parsed.invalid ? 'invalid' : null
                        change({ ttl: parsed.value ?? 0 })
                      }}
                      placeholder="5–300"
                      isDisabled={locked}
                      isInvalid={settingsError?.field === 'ttl'}
                      errorMessage={settingsError?.field === 'ttl' ? settingsError.message : undefined}
                    />
                  </div>

                  <Select
                    id="network-interface"
                    label="网络连接"
                    className="w-full"
                    selectedKey={config.interfaceName}
                    onSelectionChange={key => change({ interfaceName: key === null ? '' : String(key) })}
                    isDisabled={locked}
                  >
                    {interfaceItems.map(item => (
                      <SelectItem key={item.id} id={item.id}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </Select>
                </form>
              </div>
            </TabPanel>

            <TabPanel id="logs" className="flex flex-col gap-3 pt-1">
              <div className="flex items-center justify-between gap-3">
                <span className="text-body-2-medium text-text-secondary">
                  {snapshot?.logs.length ? `${snapshot.logs.length} 条记录` : '暂无记录'}
                </span>
                <Button
                  variant="secondary"
                  size="small"
                  leadingIcon={busy === '正在刷新日志' ? BusySpinner : RiRefreshLine}
                  disabled={!isDesktop || locked}
                  onClick={() => {
                    void action('正在刷新日志', refresh)
                  }}
                >
                  刷新
                </Button>
              </div>

              {!snapshot?.logs.length ? (
                <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-separator-border bg-background-primary-default p-8 text-center">
                  <RiTerminalBoxLine className="size-8 text-foreground-icon-tertiary" aria-hidden />
                  <span className="text-body-medium text-text-primary">暂无记录</span>
                </div>
              ) : (
                <div
                  role="log"
                  aria-label="服务日志"
                  className="overflow-hidden rounded-xl border border-separator-border bg-background-primary-default"
                >
                  <Table aria-label="服务日志" size="sm">
                    <TableHeader>
                      <TableColumn isRowHeader className="w-[92px]">时间</TableColumn>
                      <TableColumn className="w-[84px]">级别</TableColumn>
                      <TableColumn>记录</TableColumn>
                    </TableHeader>
                    <TableBody>
                      {[...snapshot.logs].reverse().map((entry, index) => {
                        const lvl = entry.level.toLowerCase()
                        const chipColor = lvl === 'error' ? 'rose' : lvl === 'warn' ? 'yellow' : 'neutral'
                        return (
                          <TableRow key={`${entry.timestamp}-${index}`} id={`${entry.timestamp}-${index}`}>
                            <TableCell>
                              <time dateTime={new Date(entry.timestamp * 1000).toISOString()} className="font-mono text-caption-1-medium text-text-secondary">
                                {displayTime(entry.timestamp)}
                              </time>
                            </TableCell>
                            <TableCell>
                              <Chip variant="caption" color={chipColor}>{entry.level.toUpperCase()}</Chip>
                            </TableCell>
                            <TableCell>
                              <span className="font-mono text-body-2-regular text-text-primary break-words">{entry.message}</span>
                            </TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </TabPanel>
          </ModalBody>
          {dirty && !busy && (
            <ModalFooter className="border-t border-separator-border pt-3 sm:justify-between">
              <span role="status" className="text-body-medium text-text-primary">有未保存的更改</span>
              <div className="flex items-center gap-2">
                <Button variant="secondary" onClick={discard}>放弃更改</Button>
                <Button
                  disabled={!isDesktop || Boolean(connectionError)}
                  onClick={() => {
                    void save()
                  }}
                >
                  {running ? '保存并应用' : '保存'}
                </Button>
              </div>
            </ModalFooter>
          )}
        </Tabs>
      </Modal>

      {/* Add / Edit Project Modal */}
      <Modal
        isOpen={Boolean(routeEditor)}
        onOpenChange={next => {
          if (!next && !locked) setRouteEditor(null)
        }}
        isDismissable={!locked}
        isKeyboardDismissDisabled={locked}
        size="lg"
      >
        {routeEditor && (
          <>
            <ModalHeader
              title={config.routes.some(route => route.id === routeEditor.id) ? '编辑项目' : '添加项目'}
              closeLabel="关闭"
            />
            <ModalBody>
              <form id="project-form" aria-label="项目" className="flex flex-col gap-3" onSubmit={submitRoute}>
                {settingsError && (
                  <InlineBanner
                    tone="error"
                    title={settingsError.message}
                    actions={
                      <Button variant="secondary" size="small" disabled={locked} onClick={openSettingsError}>
                        前往设置
                      </Button>
                    }
                  />
                )}

                <Input
                  ref={routeAddressRef}
                  id="route-address"
                  name="localAddress"
                  label="本地网址"
                  inputMode="url"
                  isRequired
                  autoCorrect="off"
                  spellCheck="false"
                  placeholder="http://localhost:3002"
                  value={localAddress}
                  isDisabled={locked}
                  isInvalid={routeError?.field === 'address'}
                  errorMessage={routeError?.field === 'address' ? routeError.message : undefined}
                  onChange={value => {
                    setRouteError(null)
                    setLocalAddress(value)
                  }}
                />

                <Input
                  id="route-url"
                  name="projectAddress"
                  label="访问网址"
                  inputMode="url"
                  isRequired
                  autoCorrect="off"
                  spellCheck="false"
                  placeholder="app.localhost"
                  value={projectAddress}
                  isDisabled={locked}
                  isInvalid={routeError?.field === 'url'}
                  errorMessage={routeError?.field === 'url' ? routeError.message : undefined}
                  onChange={value => {
                    setRouteError(null)
                    projectAddressEdited.current = true
                    setProjectAddress(value)
                  }}
                />

                {liveProjectPreview && (
                  <div className="flex flex-col gap-1.5 rounded-xl border border-separator-border bg-background-secondary-default p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-body-2-medium text-text-secondary">生效地址</span>
                      <Chip variant="caption" color={liveProjectPreview.isLocal ? 'blue' : 'lime'}>
                        {liveProjectPreview.isLocal ? '本机' : '局域网'}
                      </Chip>
                    </div>
                    <div className="flex flex-col gap-1">
                      {liveProjectPreview.urls.map(url => (
                        <span key={url} className="font-mono text-body-2-medium text-text-primary break-all">
                          {url}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                <Input
                  id="route-name"
                  name="name"
                  label="名称"
                  placeholder="我的网站"
                  value={routeEditor.name}
                  isDisabled={locked}
                  isInvalid={routeError?.field === 'name'}
                  errorMessage={routeError?.field === 'name' ? routeError.message : undefined}
                  onChange={value => {
                    setRouteError(null)
                    setRouteEditor({ ...routeEditor, name: value })
                  }}
                />
              </form>
            </ModalBody>
            <ModalFooter>
              <Button variant="secondary" disabled={locked} onClick={() => setRouteEditor(null)}>
                取消
              </Button>
              <Button
                type="submit"
                form="project-form"
                disabled={!isDesktop || !loaded || locked || Boolean(connectionError)}
                leadingIcon={busy === '正在保存并启用项目' ? BusySpinner : undefined}
              >
                保存并启用
              </Button>
            </ModalFooter>
          </>
        )}
      </Modal>

      {/* Alert Dialog */}
      <AlertDialog
        isOpen={Boolean(confirm)}
        onOpenChange={next => {
          if (!next && !locked) setConfirm(null)
        }}
        title={confirm?.kind === 'uninstall' ? '卸载服务？' : '移除项目？'}
        description={
          confirm?.kind === 'uninstall'
            ? '项目网址会停止。其他设备如果用了这台 Mac 的 DNS，需要改回去。项目列表会保留。'
            : `「${confirm?.kind === 'route' ? confirm.route.name || confirm.route.subdomain : ''}」移除后，保存才会生效。`
        }
        cancelLabel="取消"
        confirmLabel={confirm?.kind === 'uninstall' ? '卸载服务' : '移除'}
        onConfirm={async () => {
          if (locked) return
          if (confirm?.kind === 'route') {
            change({ routes: config.routes.filter(route => route.id !== confirm.route.id) })
            setConfirm(null)
          } else if (confirm?.kind === 'uninstall') {
            await action(
              '正在卸载服务',
              async () => {
                await api.uninstallService()
                setConfirm(null)
              },
              '服务已卸载。'
            )
          }
        }}
      />
    </>
  )
}
