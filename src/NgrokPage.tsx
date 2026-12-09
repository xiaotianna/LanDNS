import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  RiErrorWarningFill,
  RiExternalLinkLine,
  RiFileCopyLine,
  RiGlobalLine,
  RiInformationFill,
  RiKeyLine,
  RiPlayLine,
  RiStopLine,
  RiTerminalBoxLine,
} from '@remixicon/react'
import { api } from './api'
import { DEFAULT_NGROK_SETTINGS, type NgrokSettings, type NgrokStatus, type ProxyRoute } from './types'
import { Accordion, AccordionItem } from '@/components/base/accordion/accordion'
import { Chip } from '@/components/base/badges/chip'
import { StatusDot } from '@/components/base/badges/status-dot'
import { Button } from '@/components/base/buttons/button'
import { Input } from '@/components/base/input/input'
import { AlertDialog } from '@/components/base/modal/modal'
import { Select, SelectItem } from '@/components/base/select/select'
import { Spinner, SpinnerGlyph } from '@/components/base/spinner/spinner'
import { Table, TableBody, TableCell, TableColumn, TableHeader, TableRow } from '@/components/base/table/table'
import { toast } from '@/components/base/toast/toast'
import { cx } from '@/utils/cx'

type Run = (label: string, work: () => Promise<void>, success?: string) => Promise<void> | undefined

const MANUAL_TARGET = '__manual__'
const NGROK_AUTH_URL = 'https://dashboard.ngrok.com/get-started/your-authtoken'
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

function BusySpinner({ className }: { className?: string }) {
  return <SpinnerGlyph size="sm" className={cx(className, 'text-current')} />
}

export function NgrokPage({
  desktop,
  disabled,
  busy,
  routes,
  run,
}: {
  desktop: boolean
  disabled: boolean
  busy: string | null
  routes: ProxyRoute[]
  run: Run
}) {
  const hydrated = useRef(false)
  const holdSave = useRef(false)
  const [status, setStatus] = useState<NgrokStatus | null>(null)
  const [form, setForm] = useState<NgrokSettings>(DEFAULT_NGROK_SETTINGS)
  const [token, setToken] = useState('')
  const [advanced, setAdvanced] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [confirmStop, setConfirmStop] = useState(false)
  const [preferManual, setPreferManual] = useState(false)
  const formRef = useRef(form)
  formRef.current = form

  useEffect(() => {
    if (!desktop) return
    let stop = false
    const pull = async () => {
      try {
        const next = await api.ngrokStatus()
        if (stop) return
        setStatus(next)
        setLoadError(null)
        if (!hydrated.current) {
          hydrated.current = true
          setForm(next.settings)
          if (next.settings.publicUrl || next.settings.hostHeader || next.settings.trafficPolicyFile) setAdvanced(true)
        }
      } catch (error) {
        if (!stop) setLoadError(errorText(error))
      }
    }
    void pull()
    const timer = window.setInterval(() => {
      void pull()
    }, 2000)
    return () => {
      stop = true
      window.clearInterval(timer)
    }
  }, [desktop])

  useEffect(() => {
    if (!desktop || !hydrated.current || holdSave.current || status?.running) return
    const timer = window.setTimeout(() => {
      void api.ngrokSave(formRef.current).catch(() => {})
    }, 400)
    return () => window.clearTimeout(timer)
  }, [desktop, form, status?.running])

  const tunnel = status?.tunnels.find(item => item.publicUrl.startsWith('https://')) ?? status?.tunnels[0]
  const running = status?.running ?? false
  const fieldsLocked = disabled || running
  const matchedProjectId =
    routes.find(
      route => form.target === `http://localhost:${route.port}` || form.target === `http://127.0.0.1:${route.port}`
    )?.id ?? ''
  const projectId = preferManual ? MANUAL_TARGET : matchedProjectId || MANUAL_TARGET

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      toast.success('已复制')
    } catch {
      toast.error('无法访问剪贴板，请选择并复制内容。')
    }
  }

  const patch = (partial: Partial<NgrokSettings>) => setForm(current => ({ ...current, ...partial }))

  const start = (event?: FormEvent) => {
    event?.preventDefault()
    if (fieldsLocked || !form.target.trim()) {
      document.getElementById('ngrok-target')?.focus()
      return
    }
    holdSave.current = true
    void run(
      '正在启动',
      async () => {
        try {
          const next = await api.ngrokStart(form)
          setStatus(next)
          setForm(next.settings)
        } finally {
          holdSave.current = false
        }
      },
      '已开始分享。'
    )
  }

  const saveToken = (event: FormEvent) => {
    event.preventDefault()
    if (disabled || !token.trim()) {
      document.getElementById('ngrok-token')?.focus()
      return
    }
    void run(
      '正在保存令牌',
      async () => {
        setStatus(await api.ngrokSetAuthtoken(token.trim()))
        setToken('')
      },
      '令牌已保存。'
    )
  }

  const checking = desktop && !status && !loadError
  const detectionLabel = !desktop
    ? '打开桌面应用后检查'
    : checking
      ? '正在检查'
      : status?.installed
        ? `ngrok ${status.version ?? ''}`.trim()
        : '未安装'

  const projectItems = [
    { id: MANUAL_TARGET, label: '手动填写' },
    ...routes.map(route => ({
      id: route.id,
      label: `${route.name || route.subdomain} · localhost:${route.port}`,
    })),
  ]

  return (
    <div className="flex w-full flex-col gap-3">
      {loadError && (
        <div
          role="alert"
          className="flex w-full items-center gap-2.5 rounded-xl border border-separator-border bg-background-primary-default px-3.5 py-2.5 shadow-card"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-notification-error-background text-notification-error-foreground">
            <RiErrorWarningFill className="size-4" aria-hidden />
          </span>
          <span className="text-body-medium text-text-primary break-words">{loadError}</span>
        </div>
      )}

      {status?.message && (
        <div
          role="status"
          className="flex w-full items-center gap-2.5 rounded-xl border border-separator-border bg-background-primary-default px-3.5 py-2.5 shadow-card"
        >
          <span
            className={cx(
              'flex size-8 shrink-0 items-center justify-center rounded-full',
              running
                ? 'bg-notification-information-background text-notification-information-foreground'
                : 'bg-notification-error-background text-notification-error-foreground'
            )}
          >
            {running ? <RiInformationFill className="size-4" aria-hidden /> : <RiErrorWarningFill className="size-4" aria-hidden />}
          </span>
          <span className="text-body-medium text-text-primary break-words">{status.message}</span>
        </div>
      )}

      {!desktop ? (
        <div className="flex w-full flex-col items-center justify-center gap-3 rounded-xl border border-separator-border bg-background-primary-default p-8 text-center shadow-card">
          <div className="flex size-12 items-center justify-center rounded-full bg-background-secondary-default text-foreground-icon-secondary">
            <RiGlobalLine className="size-6" aria-hidden />
          </div>
          <p className="text-headline-medium text-text-primary">在桌面应用中使用</p>
        </div>
      ) : checking ? (
        <div className="flex w-full items-center justify-center gap-3 rounded-xl border border-separator-border bg-background-primary-default p-8 shadow-card">
          <Spinner size="sm" />
          <span className="text-body-medium text-text-secondary">{detectionLabel}</span>
        </div>
      ) : status && !status.installed ? (
        <div className="flex w-full flex-col items-center justify-center gap-3 rounded-xl border border-separator-border bg-background-primary-default p-8 text-center shadow-card">
          <div className="flex size-12 items-center justify-center rounded-full bg-background-secondary-default text-foreground-icon-secondary">
            <RiTerminalBoxLine className="size-6" aria-hidden />
          </div>
          <p className="text-headline-medium text-text-primary">未安装 ngrok</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <code className="rounded-lg border border-separator-border bg-background-secondary-default px-3 py-1.5 font-mono text-body-2-medium text-text-primary">
              brew install --cask ngrok
            </code>
            <Button
              variant="secondary"
              size="small"
              leadingIcon={RiFileCopyLine}
              onClick={() => {
                void copy('brew install --cask ngrok')
              }}
            >
              复制安装命令
            </Button>
          </div>
        </div>
      ) : status?.installed && !status.authtokenConfigured ? (
        <div className="w-full rounded-xl border border-separator-border bg-background-primary-default p-4 shadow-card">
          <form aria-label="保存 ngrok 令牌" className="flex flex-col gap-3" onSubmit={saveToken}>
            <div className="flex items-center gap-2">
              <RiKeyLine className="size-5 text-foreground-icon-secondary" aria-hidden />
              <span className="text-headline-medium text-text-primary">Authtoken</span>
            </div>
            <Input
              id="ngrok-token"
              label="Authtoken"
              type="password"
              isRequired
              autoCorrect="off"
              spellCheck="false"
              value={token}
              onChange={setToken}
              isDisabled={disabled}
            />
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="secondary"
                type="button"
                leadingIcon={RiExternalLinkLine}
                disabled={disabled}
                onClick={() => {
                  void run('正在打开浏览器', () => api.openNgrokUrl(NGROK_AUTH_URL))
                }}
              >
                申请
              </Button>
              <Button
                type="submit"
                disabled={disabled || !token.trim()}
                leadingIcon={busy === '正在保存令牌' ? BusySpinner : undefined}
              >
                保存
              </Button>
            </div>
          </form>
        </div>
      ) : status?.installed && running ? (
        <div className="flex w-full flex-col gap-3">
          {running && !status?.owned && (
            <div
              role="status"
              className="flex w-full items-center gap-2.5 rounded-xl border border-separator-border bg-background-primary-default px-3.5 py-2.5 shadow-card"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-notification-information-background text-notification-information-foreground">
                <RiInformationFill className="size-4" aria-hidden />
              </span>
              <span className="text-body-medium text-text-primary">ngrok 已在运行</span>
            </div>
          )}

          {tunnel ? (
            <div className="flex w-full flex-col gap-3.5 rounded-xl border border-separator-border bg-background-primary-default p-4 shadow-card">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <Chip color="lime" className="gap-1.5 px-2.5 py-1">
                    <StatusDot color="green" halo={false} />
                    <span>分享中</span>
                  </Chip>
                  <span className="text-body-2-medium text-text-secondary">{detectionLabel}</span>
                </div>
                {tunnel.addr && <span className="font-mono text-body-2-regular text-text-secondary">转发到 {tunnel.addr}</span>}
              </div>

              <div className="rounded-lg border border-separator-border bg-background-secondary-default px-3 py-2 font-mono text-body-medium text-text-primary break-all select-all">
                {tunnel.publicUrl}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  variant="secondary"
                  size="small"
                  leadingIcon={RiFileCopyLine}
                  onClick={() => {
                    void copy(tunnel.publicUrl)
                  }}
                >
                  复制
                </Button>
                {status?.inspectUrl && (
                  <Button
                    variant="secondary"
                    size="small"
                    disabled={disabled}
                    onClick={() => {
                      void run('正在打开请求检查', () => api.openNgrokUrl(status.inspectUrl!))
                    }}
                  >
                    请求
                  </Button>
                )}
                <Button
                  size="small"
                  leadingIcon={RiExternalLinkLine}
                  disabled={disabled}
                  onClick={() => {
                    void run('正在打开浏览器', () => api.openNgrokUrl(tunnel.publicUrl))
                  }}
                >
                  打开
                </Button>
                <Button
                  variant="danger"
                  size="small"
                  leadingIcon={busy === '正在停止' ? BusySpinner : RiStopLine}
                  disabled={disabled}
                  onClick={() => setConfirmStop(true)}
                >
                  停止
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex w-full flex-col items-center justify-center gap-3 rounded-xl border border-separator-border bg-background-primary-default p-8 text-center shadow-card">
              <Spinner size="md" />
              <p className="text-headline-medium text-text-primary">正在获取公网地址</p>
            </div>
          )}
        </div>
      ) : status?.installed ? (
        <div className="flex w-full flex-col gap-3.5 rounded-xl border border-separator-border bg-background-primary-default p-4 shadow-card">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-body-medium text-text-secondary">{detectionLabel} · 令牌已配置</span>
            <Chip color="neutral" className="gap-1.5 px-2.5 py-1">
              <StatusDot color="yellow" halo={false} />
              <span>未启动</span>
            </Chip>
          </div>

          <form aria-label="开始分享" className="flex flex-col gap-3" onSubmit={start}>
            {routes.length > 0 && (
              <Select
                label="项目"
                className="w-full"
                selectedKey={projectId}
                onSelectionChange={key => {
                  const id = key === null ? '' : String(key)
                  if (!id || id === MANUAL_TARGET) {
                    setPreferManual(true)
                    return
                  }
                  const route = routes.find(item => item.id === id)
                  if (!route) return
                  setPreferManual(false)
                  patch({ target: `http://localhost:${route.port}` })
                }}
                isDisabled={fieldsLocked}
              >
                {projectItems.map(item => (
                  <SelectItem key={item.id} id={item.id}>
                    {item.label}
                  </SelectItem>
                ))}
              </Select>
            )}

            <Input
              id="ngrok-target"
              label="本地地址"
              isRequired
              inputMode="url"
              autoCorrect="off"
              spellCheck="false"
              placeholder="http://localhost:8080"
              value={form.target}
              onChange={value => {
                setPreferManual(true)
                patch({ target: value })
              }}
              isDisabled={fieldsLocked}
            />

            <Accordion
              variant="divided"
              expandedKeys={advanced ? ['advanced'] : []}
              onExpandedChange={keys => setAdvanced(keys.has('advanced'))}
            >
              <AccordionItem id="advanced" title="更多">
                <div className="flex flex-col gap-3 pt-1">
                  <Input
                    id="ngrok-url"
                    label="固定网址"
                    inputMode="url"
                    autoCorrect="off"
                    spellCheck="false"
                    placeholder="https://name.ngrok-free.dev"
                    value={form.publicUrl}
                    onChange={value => patch({ publicUrl: value })}
                    isDisabled={fieldsLocked}
                  />
                  <Input
                    id="ngrok-host"
                    label="Host 头"
                    autoCorrect="off"
                    spellCheck="false"
                    placeholder="localhost:8080"
                    value={form.hostHeader}
                    onChange={value => patch({ hostHeader: value })}
                    isDisabled={fieldsLocked}
                  />
                  <Input
                    id="ngrok-policy"
                    label="策略文件"
                    autoCorrect="off"
                    spellCheck="false"
                    placeholder="/绝对路径/policy.json"
                    value={form.trafficPolicyFile}
                    onChange={value => patch({ trafficPolicyFile: value })}
                    isDisabled={fieldsLocked}
                  />
                </div>
              </AccordionItem>
            </Accordion>

            <div className="flex justify-end">
              <Button
                type="submit"
                leadingIcon={busy === '正在启动' ? BusySpinner : RiPlayLine}
                disabled={fieldsLocked || !status?.installed || !status.authtokenConfigured}
              >
                开始分享
              </Button>
            </div>
          </form>
        </div>
      ) : null}

      {desktop && !!status?.logs.length && (
        <Accordion variant="separated" className="w-full">
          <AccordionItem id="ngrok-logs" title={`输出 ${status.logs.length}`}>
            <div role="log" aria-label="ngrok 输出" className="max-h-72 overflow-y-auto rounded-xl border border-separator-border">
              <Table aria-label="ngrok 输出" size="sm">
                <TableHeader>
                  <TableColumn isRowHeader>记录</TableColumn>
                </TableHeader>
                <TableBody>
                  {status.logs.map((line, index) => (
                    <TableRow key={`${index}-${line.slice(0, 24)}`} id={`${index}-${line.slice(0, 24)}`}>
                      <TableCell>
                        <span className="font-mono text-body-2-regular text-text-primary break-all">{line}</span>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </AccordionItem>
        </Accordion>
      )}

      <AlertDialog
        isOpen={confirmStop}
        onOpenChange={next => {
          if (!next && !disabled) setConfirmStop(false)
        }}
        title="停止分享？"
        description={status?.owned ? '公网地址会失效。' : '会结束当前的 ngrok。'}
        cancelLabel="取消"
        confirmLabel="停止"
        onConfirm={async () => {
          if (disabled) return
          await run(
            '正在停止',
            async () => {
              setStatus(await api.ngrokStop())
              setConfirmStop(false)
            },
            '已停止。'
          )
        }}
      />
    </div>
  )
}
