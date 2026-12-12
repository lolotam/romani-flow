import { useCallback, useEffect, useRef, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useToast } from '@/hooks/use-toast';
import { useLanguage } from '@/contexts/LanguageContext';
import { useAuth } from '@/hooks/useAuth';
import {
  fetchMcpConnections,
  type McpConnectionRow,
  type McpConnectionsPayload,
} from '@/lib/api/mcpConnections';
import { Copy, ExternalLink, Plug, RefreshCw, ShieldAlert } from 'lucide-react';

/**
 * The MCP connections of the workspace.
 *
 * The page shows two things: how an assistant of the operator may be linked
 * to Romani, and what the server recorded about the links that already
 * exist.
 *
 * The history is never stored in the browser: it is read from the server
 * every time the page is opened, and it is dropped as soon as the account
 * changes. A row says that a grant was made, that it was revoked, and when a
 * tool was last recorded for it. It says nothing about whether an assistant
 * is online right now.
 */

/** The guide of every host Romani supports. */
const HOST_GUIDES: Record<string, string> = {
  claude: 'settings.mcpConnections.hosts.claude.guide',
  chatgpt: 'settings.mcpConnections.hosts.chatgpt.guide',
};

/** The scope names and what they allow, in the order the operator reads them. */
const SCOPE_LABELS: Record<string, string> = {
  'documents.read': 'settings.mcpConnections.scopes.documents.read',
  'documents.write': 'settings.mcpConnections.scopes.documents.write',
  'settings.read': 'settings.mcpConnections.scopes.settings.read',
  'settings.write': 'settings.mcpConnections.scopes.settings.write',
  'whatsapp.read': 'settings.mcpConnections.scopes.whatsapp.read',
  'whatsapp.write': 'settings.mcpConnections.scopes.whatsapp.write',
  'whatsapp.send.confirmation': 'settings.mcpConnections.scopes.whatsapp.send.confirmation',
};

interface McpConnectionsSettingsProps {
  /** Bumped by the page when the operator comes back from a consent. */
  refreshKey?: number;
}

export default function McpConnectionsSettings({ refreshKey = 0 }: McpConnectionsSettingsProps) {
  const { t, language } = useLanguage();
  const { user } = useAuth();
  const { toast } = useToast();

  const [payload, setPayload] = useState<McpConnectionsPayload | null>(null);
  const [rows, setRows] = useState<McpConnectionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const urlRef = useRef<HTMLSpanElement | null>(null);

  // The rows of one account are never shown for another one.
  const accountKey = `${user?.id ?? ''}:${user?.role ?? ''}`;

  const load = useCallback(
    (targetPage: number, signal?: AbortSignal) => {
      setLoading(true);
      setFailure(null);
      return fetchMcpConnections(targetPage, signal).then(({ data, error }) => {
        if (signal?.aborted) return;
        if (error || !data) {
          setRows([]);
          setPayload(null);
          setHasMore(false);
          setFailure(error?.message ?? t('settings.mcpConnections.errors.loadFailed'));
          setLoading(false);
          return;
        }
        setPayload(data);
        setRows(data.items);
        setHasMore(data.hasMore);
        setLoading(false);
      });
    },
    [t],
  );

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setRows([]);
    setPayload(null);
    setHasMore(false);
    setPage(1);
    void load(1, controller.signal).then(() => {
      if (!active) return;
    });
    return () => {
      active = false;
      controller.abort();
    };
    // The rows belong to one account and one role: they are read again when
    // either of them changes.
  }, [accountKey, refreshKey, load]);

  // The operator may come back from the browser of the assistant. The
  // history is read again then, so the consent and the revocation it caused
  // are visible.
  useEffect(() => {
    const onFocus = () => {
      void load(page);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load, page]);

  const formatDate = useCallback(
    (value: string | null) => {
      if (!value) return t('settings.mcpConnections.unknown');
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return t('settings.mcpConnections.unknown');
      try {
        // The named zone cannot be asked for together with `dateStyle`, so
        // every part of the moment is named by hand.
        return new Intl.DateTimeFormat(language === 'ar' ? 'ar' : 'en', {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          timeZoneName: 'short',
        }).format(date);
      } catch {
        return date.toISOString();
      }
    },
    [language, t],
  );

  const copyValue = useCallback(
    async (value: string, label: string) => {
      try {
        await navigator.clipboard.writeText(value);
        toast({ title: t('settings.mcpConnections.toasts.copied'), description: label });
      } catch {
        // The browser may refuse the clipboard. The text is selected instead,
        // so the operator can copy it by hand.
        const node = urlRef.current;
        if (node) {
          const range = document.createRange();
          range.selectNodeContents(node);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        }
        toast({
          title: t('settings.mcpConnections.toasts.copyFailed'),
          description: t('settings.mcpConnections.toasts.copyFallback'),
          variant: 'destructive',
        });
      }
    },
    [t, toast],
  );

  // The account of a workspace row is a name, not a key of the dictionary.
  const accountText = useCallback(
    (value: string | undefined) => {
      if (!value) return t('settings.mcpConnections.accountUnavailable');
      return value.startsWith('settings.') ? t(value) : value;
    },
    [t],
  );

  const setup = payload?.setup ?? null;
  const disabled = payload !== null && !payload.enabled;

  return (
    <Card className="shadow-elegent">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Plug aria-hidden="true" className="h-5 w-5" />
          <span>{t('settings.mcpConnections.title')}</span>
        </CardTitle>
        <CardDescription>{t('settings.mcpConnections.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {loading && (
          <p role="status" className="text-sm text-muted-foreground">
            {t('settings.mcpConnections.loading')}
          </p>
        )}

        {!loading && failure && (
          <div role="alert" className="space-y-3 rounded-lg border border-destructive/40 p-4">
            <p className="font-medium text-destructive">{t('settings.mcpConnections.errors.loadFailed')}</p>
            <p className="text-sm text-muted-foreground">{failure}</p>
            <Button variant="outline" onClick={() => void load(page)}>
              <RefreshCw aria-hidden="true" className="h-4 w-4 me-2" />
              {t('settings.mcpConnections.retry')}
            </Button>
          </div>
        )}

        {!loading && !failure && disabled && (
          <div className="rounded-lg border p-4">
            <p className="font-medium">{t('settings.mcpConnections.disabledTitle')}</p>
            <p className="mt-1 text-sm text-muted-foreground">{t('settings.mcpConnections.disabledDescription')}</p>
          </div>
        )}

        {!loading && !failure && setup && (
          <>
            <section className="space-y-3">
              <h3 className="text-lg font-semibold">{t('settings.mcpConnections.serverSection')}</h3>
              <p className="text-sm text-muted-foreground">{t('settings.mcpConnections.serverDescription')}</p>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <span
                  ref={urlRef}
                  dir="ltr"
                  className="min-w-0 flex-1 break-all rounded-md border bg-muted/40 px-3 py-2 font-mono text-sm"
                >
                  {setup.mcpUrl}
                </span>
                <Button
                  variant="outline"
                  onClick={() => void copyValue(setup.mcpUrl, t('settings.mcpConnections.serverUrl'))}
                >
                  <Copy aria-hidden="true" className="h-4 w-4 me-2" />
                  {t('settings.mcpConnections.copyUrl')}
                </Button>
              </div>
              <details className="rounded-md border p-3">
                <summary className="cursor-pointer text-sm font-medium">
                  {t('settings.mcpConnections.advancedTitle')}
                </summary>
                <dl className="mt-3 grid gap-3 sm:grid-cols-2">
                  {(
                    [
                      ['issuer', setup.issuer],
                      ['authorizationEndpoint', setup.authorizationEndpoint],
                      ['tokenEndpoint', setup.tokenEndpoint],
                      ['resourceMetadataUrl', setup.resourceMetadataUrl],
                      ['authorizationServerMetadataUrl', setup.authorizationServerMetadataUrl],
                    ] as const
                  )
                    .filter(([, value]) => Boolean(value))
                    .map(([key, value]) => (
                      <div key={key} className="min-w-0">
                        <dt className="text-xs text-muted-foreground">
                          {t(`settings.mcpConnections.fields.${key}`)}
                        </dt>
                        <dd dir="ltr" className="break-all font-mono text-xs">
                          {value}
                        </dd>
                      </div>
                    ))}
                </dl>
              </details>
            </section>

            <section className="space-y-4">
              <h3 className="text-lg font-semibold">{t('settings.mcpConnections.hostsSection')}</h3>
              {setup.hosts.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  {t('settings.mcpConnections.hostsUnavailable')}
                </p>
              )}
              {setup.hosts.map((host) => (
                <article key={host.id} className="rounded-lg border p-4">
                  <h4 className="font-medium">{t(host.labelKey)}</h4>
                  <p className="mt-2 text-sm text-muted-foreground">
                    {t(HOST_GUIDES[host.id] ?? 'settings.mcpConnections.hosts.generic.guide')}
                  </p>
                  <ul className="mt-3 space-y-1 text-sm text-muted-foreground">
                    {host.modes.map((mode) => (
                      <li key={mode}>
                        {t('settings.mcpConnections.modeLabel')}: {t(`settings.mcpConnections.modes.${mode}`)}
                      </li>
                    ))}
                  </ul>
                  {host.clientId && host.redirectUri && (
                    <div className="mt-3 space-y-2">
                      <p className="text-sm font-medium">{t('settings.mcpConnections.manualDetails')}</p>
                      <p dir="ltr" className="break-all font-mono text-xs">
                        {host.clientId}
                      </p>
                      <p dir="ltr" className="break-all font-mono text-xs">
                        {host.redirectUri}
                      </p>
                    </div>
                  )}
                </article>
              ))}
              <div className="rounded-lg border p-4">
                <p className="font-medium">{t('settings.mcpConnections.scopesTitle')}</p>
                <ul className="mt-2 space-y-2 text-sm text-muted-foreground">
                  {setup.scopes.map((scope) => (
                    <li key={scope.name}>
                      <span dir="ltr" className="font-mono text-xs">
                        {scope.name}
                      </span>{' '}
                      — {t(SCOPE_LABELS[scope.name] ?? scope.name)}
                    </li>
                  ))}
                </ul>
              </div>
              <div className="rounded-lg border p-4">
                <p className="flex items-center gap-2 font-medium">
                  <ShieldAlert aria-hidden="true" className="h-4 w-4" />
                  {t('settings.mcpConnections.revokeTitle')}
                </p>
                <p className="mt-2 text-sm text-muted-foreground">
                  {t('settings.mcpConnections.revokeDescription')}
                </p>
                <a
                  href="/api/mcp/links/revoke"
                  className="mt-3 inline-flex min-h-11 items-center gap-2 rounded-md border px-3 py-2 text-sm"
                >
                  <ExternalLink aria-hidden="true" className="h-4 w-4" />
                  {t('settings.mcpConnections.revokeLink')}
                </a>
              </div>
            </section>
          </>
        )}

        {!loading && !failure && payload && (
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-lg font-semibold">{t('settings.mcpConnections.historyTitle')}</h3>
              <Button variant="ghost" size="sm" onClick={() => void load(page)}>
                <RefreshCw aria-hidden="true" className="h-4 w-4 me-2" />
                {t('settings.mcpConnections.refresh')}
              </Button>
            </div>
            <p className="text-sm text-muted-foreground">{t('settings.mcpConnections.historyMeaning')}</p>
            {rows.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('settings.mcpConnections.historyEmpty')}</p>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('settings.mcpConnections.columns.client')}</TableHead>
                        {payload.visibility === 'workspace' && (
                          <TableHead>{t('settings.mcpConnections.columns.account')}</TableHead>
                        )}
                        <TableHead>{t('settings.mcpConnections.columns.granted')}</TableHead>
                        <TableHead>{t('settings.mcpConnections.columns.revoked')}</TableHead>
                        <TableHead>{t('settings.mcpConnections.columns.lastUse')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((row, index) => (
                        <TableRow key={`${row.grantedAt}-${row.clientLabelKey}-${index}`}>
                          <TableCell>{t(row.clientLabelKey)}</TableCell>
                          {payload.visibility === 'workspace' && (
                            <TableCell>{accountText(row.accountLabel)}</TableCell>
                          )}
                          <TableCell>{formatDate(row.grantedAt)}</TableCell>
                          <TableCell>{row.revokedAt ? formatDate(row.revokedAt) : t('settings.mcpConnections.stillGranted')}</TableCell>
                          <TableCell>
                            {row.lastRecordedToolAt ? (
                              formatDate(row.lastRecordedToolAt)
                            ) : (
                              <Badge variant="secondary">{t('settings.mcpConnections.unknown')}</Badge>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page <= 1}
                    onClick={() => setPage((value) => Math.max(1, value - 1))}
                  >
                    {t('settings.mcpConnections.previous')}
                  </Button>
                  <span className="text-sm text-muted-foreground">{t('settings.mcpConnections.page', { page })}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!hasMore}
                    onClick={() => setPage((value) => value + 1)}
                  >
                    {t('settings.mcpConnections.next')}
                  </Button>
                </div>
              </>
            )}
          </section>
        )}
      </CardContent>
    </Card>
  );
}
