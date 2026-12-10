import { useDeferredValue, useEffect, useRef, useState } from "react";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";
import {
  accessSetupError,
  fetchLabels,
  fetchMailboxes,
  fetchThreads,
  searchThreads,
  THREAD_PAGE_SIZE,
  type ThreadCursor,
} from "./api";
import { AccessSetup } from "./components/AccessSetup";
import { AgentSettings } from "./components/AgentSettings";
import { AiSettings } from "./components/AiSettings";
import { Contacts } from "./components/Contacts";
import { ContactSettings } from "./components/ContactSettings";
import { GeneralSettings } from "./components/GeneralSettings";
import { NotificationSettings } from "./components/NotificationSettings";
import { SpamSettings } from "./components/SpamSettings";
import { SendingSettings } from "./components/SendingSettings";
import { MailRulesSettings } from "./components/MailRulesSettings";
import { ComposeEmailProvider, useCompose } from "./components/ComposeEmail";
import { InboxIcon } from "./components/Icons";
import { MobileSidebar, Sidebar } from "./components/Sidebar";
import { ThreadList, type ThreadFilter } from "./components/ThreadList";
import { ThreadView } from "./components/ThreadView";
import { UniversalSearchProvider, UniversalSearchTrigger } from "./components/UniversalSearch";
import { useUnreadBadge } from "./pwa";
import { mailboxDomain } from "../shared/mailbox-domains";

type WorkspaceView = "inbox" | "archive" | "contacts" | "settings";
type SettingsSection = "general" | "notifications" | "inboxes" | "sending" | "contacts" | "rules" | "spam" | "ai";

export function App() {
  return (
    <ComposeEmailProvider>
    <UniversalSearchProvider>
    <Routes>
      <Route path="/" element={<Navigate to="/inbox" replace />} />
      <Route path="/inbox" element={<Workspace view="inbox" />} />
      <Route path="/inbox/:threadId" element={<Workspace view="inbox" />} />
      <Route path="/archive" element={<Workspace view="archive" />} />
      <Route path="/archive/:threadId" element={<Workspace view="archive" />} />
      <Route path="/mailboxes/:mailboxId" element={<Workspace view="inbox" mailboxScoped />} />
      <Route
        path="/mailboxes/:mailboxId/threads/:threadId"
        element={<Workspace view="inbox" mailboxScoped />}
      />
      <Route path="/domains/:domain" element={<Workspace view="inbox" domainScoped />} />
      <Route
        path="/domains/:domain/threads/:threadId"
        element={<Workspace view="inbox" domainScoped />}
      />
      <Route path="/contacts" element={<Workspace view="contacts" />} />
      <Route path="/contacts/new" element={<Workspace view="contacts" creatingContact />} />
      <Route path="/contacts/:contactId" element={<Workspace view="contacts" />} />
      <Route path="/settings" element={<Navigate to="/settings/general" replace />} />
      <Route
        path="/settings/general"
        element={<Workspace view="settings" settingsSection="general" />}
      />
      <Route
        path="/settings/contacts"
        element={<Workspace view="settings" settingsSection="contacts" />}
      />
      <Route path="/settings/rules" element={<Workspace view="settings" settingsSection="rules" />} />
      <Route
        path="/settings/rules/:ruleId"
        element={<Workspace view="settings" settingsSection="rules" />}
      />
      <Route
        path="/settings/notifications"
        element={<Workspace view="settings" settingsSection="notifications" />}
      />
      <Route path="/settings/spam" element={<Workspace view="settings" settingsSection="spam" />} />
      <Route path="/settings/sending" element={<Workspace view="settings" settingsSection="sending" />} />
      <Route path="/settings/ai" element={<Workspace view="settings" settingsSection="ai" />} />
      <Route
        path="/settings/inboxes"
        element={<Workspace view="settings" settingsSection="inboxes" />}
      />
      <Route
        path="/settings/inboxes/:mailboxId"
        element={<Workspace view="settings" settingsSection="inboxes" />}
      />
      <Route path="*" element={<Navigate to="/inbox" replace />} />
    </Routes>
    </UniversalSearchProvider>
    </ComposeEmailProvider>
  );
}

function Workspace(props: {
  view: WorkspaceView;
  mailboxScoped?: boolean;
  domainScoped?: boolean;
  settingsSection?: SettingsSection;
  creatingContact?: boolean;
}) {
  const navigate = useNavigate();
  const openCompose = useCompose();
  const location = useLocation();
  const params = useParams<{
    mailboxId?: string;
    domain?: string;
    threadId?: string;
    contactId?: string;
    ruleId?: string;
  }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const autoSelectedScope = useRef<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  const routeMailboxId = parseId(params.mailboxId);
  const selectedMailbox =
    props.mailboxScoped ||
    (props.view === "settings" && props.settingsSection === "inboxes")
      ? routeMailboxId
      : null;
  const selectedDomain =
    props.domainScoped && params.domain ? params.domain.trim().toLowerCase() : null;
  const selectedThread = parseId(params.threadId);
  const search = searchParams.get("q") ?? "";
  const filter = parseFilter(searchParams.get("filter"));
  const activeLabel = parseId(searchParams.get("label") ?? undefined);
  const deferredSearch = useDeferredValue(search.trim());
  const isArchive = props.view === "archive";
  const isMailView = props.view === "inbox" || props.view === "archive";
  const autoSelected = (location.state as { autoSelected?: boolean } | null)?.autoSelected === true;

  const mailboxes = useQuery({
    queryKey: ["mailboxes"],
    queryFn: fetchMailboxes,
    retry: (failureCount, error) => !accessSetupError(error) && failureCount < 3,
  });
  const labels = useQuery({ queryKey: ["labels"], queryFn: () => fetchLabels() });
  useUnreadBadge(
    mailboxes.data ? mailboxes.data.reduce((sum, mailbox) => sum + mailbox.unread_count, 0) : null,
  );
  const domainMailboxes =
    selectedDomain === null
      ? null
      : (mailboxes.data ?? []).filter((mailbox) => mailboxDomain(mailbox.address) === selectedDomain);
  const threadQuery = {
    mailboxId: selectedMailbox,
    domain: selectedDomain,
    labelId: activeLabel,
    unread: filter === "unread",
  };
  const threads = useInfiniteQuery({
    queryKey: ["threads", props.view, selectedMailbox, selectedDomain, deferredSearch, activeLabel, filter],
    queryFn: ({ pageParam }) =>
      deferredSearch
        ? searchThreads(deferredSearch, threadQuery)
        : fetchThreads({ ...threadQuery, status: isArchive ? "archived" : "open" }, pageParam),
    initialPageParam: null as ThreadCursor | null,
    getNextPageParam: (lastPage) => {
      const last = lastPage.at(-1);
      return deferredSearch || !last || lastPage.length < THREAD_PAGE_SIZE
        ? undefined
        : { at: last.last_message_at, id: last.id };
    },
    placeholderData: keepPreviousData,
    enabled: isMailView,
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) =>
        page.some(
          (thread) =>
            thread.draft_run_status === "queued" || thread.draft_run_status === "generating",
        ),
      )
        ? 3_000
        : 30_000,
  });
  const threadRows = threads.data?.pages.flat() ?? [];

  const listPath = isArchive
    ? "/archive"
    : selectedMailbox !== null
      ? `/mailboxes/${selectedMailbox}`
      : selectedDomain !== null
        ? `/domains/${encodeURIComponent(selectedDomain)}`
        : "/inbox";

  useEffect(() => {
    if (selectedThread !== null) autoSelectedScope.current = listPath;
  }, [listPath, selectedThread]);

  useEffect(() => {
    if (
      isMailView &&
      selectedThread === null &&
      autoSelectedScope.current !== listPath &&
      threadRows.length &&
      !threads.isPlaceholderData &&
      window.matchMedia("(min-width: 768px)").matches
    ) {
      autoSelectedScope.current = listPath;
      navigate(
        { pathname: `${threadListBase(listPath)}/${threadRows[0].id}`, search: location.search },
        { replace: true, state: { autoSelected: true } },
      );
    }
  }, [
    isMailView,
    listPath,
    location.search,
    navigate,
    selectedThread,
    threadRows,
    threads.isPlaceholderData,
  ]);

  useEffect(() => {
    if (
      props.view !== "settings" ||
      props.settingsSection !== "inboxes" ||
      selectedMailbox !== null ||
      !mailboxes.data?.length
    ) return;
    const defaultMailbox =
      mailboxes.data.find((mailbox) => mailbox.agent_mode !== "off") ?? mailboxes.data[0];
    navigate(`/settings/inboxes/${defaultMailbox.id}`, { replace: true });
  }, [mailboxes.data, navigate, props.settingsSection, props.view, selectedMailbox]);

  const selectMailbox = (id: number | null) => {
    navigate(id === null ? "/inbox" : `/mailboxes/${id}`);
  };

  const openSettings = () => {
    navigate("/settings/general");
  };

  const sidebarNav = {
    mailboxes: mailboxes.data ?? [],
    selected: selectedMailbox,
    selectedDomain,
    activeView: props.view,
    onSelect: selectMailbox,
    onSelectDomain: (domain: string) => navigate(`/domains/${encodeURIComponent(domain)}`),
    onOpenArchive: () => navigate("/archive"),
    onOpenContacts: () => navigate("/contacts"),
    onOpenSettings: openSettings,
  };

  const openInboxSettings = () => {
    const mailboxId =
      selectedMailbox ??
      mailboxes.data?.find((mailbox) => mailbox.agent_mode !== "off")?.id ??
      mailboxes.data?.[0]?.id;
    navigate(mailboxId ? `/settings/inboxes/${mailboxId}` : "/settings/inboxes");
  };

  const updateQuery = (key: "q" | "filter" | "label", value: string, defaultValue = "") => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (!value || value === defaultValue) next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: true },
    );
  };

  const selectedMailboxName = isArchive
    ? "Archive"
    : selectedMailbox !== null
      ? (mailboxes.data?.find((mailbox) => mailbox.id === selectedMailbox)?.address ?? "Inbox")
      : (selectedDomain ?? "All inboxes");
  const scopeMailboxes =
    selectedMailbox !== null
      ? (mailboxes.data ?? []).filter((mailbox) => mailbox.id === selectedMailbox)
      : (domainMailboxes ?? mailboxes.data ?? []);
  const scopeUnread = scopeMailboxes
    .reduce((sum, mailbox) => sum + mailbox.unread_count, 0);
  const inboxIsEmpty =
    props.view === "inbox" &&
    selectedThread === null &&
    !threads.isLoading &&
    !threads.isError &&
    !threads.isPlaceholderData &&
    deferredSearch === "" &&
    filter === "all" &&
    activeLabel === null &&
    threadRows.length === 0;

  const setupError = accessSetupError(mailboxes.error);
  if (setupError) {
    return (
      <AccessSetup
        error={setupError}
        onRetry={() => window.location.reload()}
        retrying={mailboxes.isFetching}
      />
    );
  }

  return (
    <div className="flex h-dvh min-h-[560px] overflow-hidden bg-background pt-[var(--app-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] text-foreground">
      <Sidebar {...sidebarNav} />
      <MobileSidebar {...sidebarNav} open={menuOpen} onOpenChange={setMenuOpen} />

      <div className="flex min-w-0 flex-1 flex-col">
      <div className="hidden h-12 shrink-0 items-center justify-end border-b bg-background px-4 md:flex">
        <UniversalSearchTrigger />
      </div>
      <div className="flex min-h-0 flex-1">
      {props.view === "contacts" ? (
        <main className="min-w-0 flex-1 overflow-hidden">
          <Contacts
            contactId={parseId(params.contactId)}
            creating={Boolean(props.creatingContact)}
            onSelect={(id, options) => navigate(`/contacts/${id}`, options)}
            onNew={() => navigate("/contacts/new")}
            onCloseDetail={() => navigate("/contacts")}
            onBack={() => navigate("/inbox")}
            onCompose={(address) => openCompose(null, { to: address })}
            onOpenConversation={(id, archived) =>
              navigate(`${archived ? "/archive" : "/inbox"}/${id}`)
            }
          />
        </main>
      ) : props.view === "settings" ? (
        <main className="min-w-0 flex-1 overflow-hidden">
          {props.settingsSection === "general" ? (
            <GeneralSettings
              onBack={() => navigate("/inbox")}
              onOpenNotifications={() => navigate("/settings/notifications")}
              onOpenInboxes={openInboxSettings}
              onOpenContacts={() => navigate("/settings/contacts")}
              onOpenRules={() => navigate("/settings/rules")}
              onOpenSpam={() => navigate("/settings/spam")}
              onOpenAi={() => navigate("/settings/ai")}
            />
          ) : props.settingsSection === "notifications" ? (
            <NotificationSettings
              onBack={() => navigate("/inbox")}
              onOpenGeneral={() => navigate("/settings/general")}
              onOpenInboxes={openInboxSettings}
              onOpenContacts={() => navigate("/settings/contacts")}
              onOpenRules={() => navigate("/settings/rules")}
              onOpenSpam={() => navigate("/settings/spam")}
              onOpenAi={() => navigate("/settings/ai")}
            />
          ) : props.settingsSection === "contacts" ? (
            <ContactSettings
              onBack={() => navigate("/inbox")}
              onOpenGeneral={() => navigate("/settings/general")}
              onOpenNotifications={() => navigate("/settings/notifications")}
              onOpenInboxes={openInboxSettings}
              onOpenContacts={() => navigate("/contacts")}
              onOpenRules={() => navigate("/settings/rules")}
              onOpenSpam={() => navigate("/settings/spam")}
              onOpenAi={() => navigate("/settings/ai")}
            />
          ) : props.settingsSection === "sending" ? (
            <SendingSettings
              onBack={() => navigate("/inbox")}
              onOpenGeneral={() => navigate("/settings/general")}
              onOpenNotifications={() => navigate("/settings/notifications")}
              onOpenInboxes={openInboxSettings}
              onOpenContacts={() => navigate("/settings/contacts")}
              onOpenRules={() => navigate("/settings/rules")}
              onOpenSpam={() => navigate("/settings/spam")}
              onOpenAi={() => navigate("/settings/ai")}
            />
          ) : props.settingsSection === "spam" ? (
            <SpamSettings
              onBack={() => navigate("/inbox")}
              onOpenGeneral={() => navigate("/settings/general")}
              onOpenNotifications={() => navigate("/settings/notifications")}
              onOpenInboxes={openInboxSettings}
              onOpenContacts={() => navigate("/settings/contacts")}
              onOpenRules={() => navigate("/settings/rules")}
              onOpenAi={() => navigate("/settings/ai")}
            />
          ) : props.settingsSection === "rules" ? (
            <MailRulesSettings
              ruleId={parseId(params.ruleId)}
              onRuleOpened={() => navigate("/settings/rules", { replace: true })}
              onBack={() => navigate("/inbox")}
              onOpenGeneral={() => navigate("/settings/general")}
              onOpenNotifications={() => navigate("/settings/notifications")}
              onOpenInboxes={openInboxSettings}
              onOpenContacts={() => navigate("/settings/contacts")}
              onOpenSpam={() => navigate("/settings/spam")}
              onOpenAi={() => navigate("/settings/ai")}
            />
          ) : props.settingsSection === "ai" ? (
            <AiSettings
              onBack={() => navigate("/inbox")}
              onOpenGeneral={() => navigate("/settings/general")}
              onOpenNotifications={() => navigate("/settings/notifications")}
              onOpenInboxes={openInboxSettings}
              onOpenContacts={() => navigate("/settings/contacts")}
              onOpenRules={() => navigate("/settings/rules")}
              onOpenSpam={() => navigate("/settings/spam")}
            />
          ) : (
            <AgentSettings
              mailboxes={mailboxes.data ?? []}
              mailboxId={selectedMailbox}
              onSelectMailbox={(id) => navigate(`/settings/inboxes/${id}`)}
              onMailboxDeleted={(nextMailboxId) =>
                navigate(
                  nextMailboxId === null
                    ? "/settings/inboxes"
                    : `/settings/inboxes/${nextMailboxId}`,
                  { replace: true },
                )
              }
              onOpenGeneral={() => navigate("/settings/general")}
              onOpenNotifications={() => navigate("/settings/notifications")}
              onOpenContacts={() => navigate("/settings/contacts")}
              onOpenRules={() => navigate("/settings/rules")}
              onOpenSpam={() => navigate("/settings/spam")}
              onOpenAi={() => navigate("/settings/ai")}
              onBack={() => navigate("/inbox")}
            />
          )}
        </main>
      ) : (
        <>
          <ThreadList
            mailboxes={mailboxes.data ?? []}
            threads={threadRows}
            labels={labels.data ?? []}
            title={selectedMailboxName}
            selected={selectedThread}
            selectedMailbox={selectedMailbox}
            scopeMailboxIds={
              selectedMailbox === null && domainMailboxes === null
                ? null
                : scopeMailboxes.map((mailbox) => mailbox.id)
            }
            archive={isArchive}
            unreadCount={!isArchive && !deferredSearch && activeLabel === null ? scopeUnread : null}
            showMailboxChip={selectedMailbox === null && (domainMailboxes?.length ?? 2) > 1}
            search={search}
            filter={filter}
            activeLabel={activeLabel}
            loading={threads.isLoading}
            fetching={threads.isFetching && !threads.isFetchingNextPage}
            hasMore={threads.hasNextPage}
            loadingMore={threads.isFetchingNextPage}
            onLoadMore={() => threads.fetchNextPage()}
            error={threads.isError}
            detailsOpen={selectedThread !== null}
            emptyInbox={inboxIsEmpty}
            onSearch={(query) => updateQuery("q", query)}
            onFilter={(nextFilter) => updateQuery("filter", nextFilter, "all")}
            onSelectLabel={(id) => updateQuery("label", id === null ? "" : String(id))}
            onOpenMenu={() => setMenuOpen(true)}
            onCompose={() => openCompose(null)}
            onOpenMailboxSettings={(id) => navigate(`/settings/inboxes/${id}`)}
            onSelect={(id) =>
              navigate({ pathname: `${threadListBase(listPath)}/${id}`, search: location.search })
            }
            onDeselect={() => navigate({ pathname: listPath, search: location.search })}
          />
          <main
            className={`min-w-0 flex-1 overflow-hidden ${selectedThread === null ? "hidden md:block" : "block"}`}
          >
            {selectedThread !== null ? (
              <ThreadView
                key={selectedThread}
                threadId={selectedThread}
                deferMarkRead={autoSelected}
                onBack={() => navigate({ pathname: listPath, search: location.search })}
                onMoved={() => navigate({ pathname: listPath, search: location.search })}
              />
            ) : (
              <EmptyReadingPane empty={inboxIsEmpty} />
            )}
          </main>
        </>
      )}
      </div>
      </div>
    </div>
  );
}

function EmptyReadingPane(props: { empty: boolean }) {
  return (
    <div className="flex h-full flex-col items-center justify-center bg-canvas px-6 pb-16 text-center">
      <span className="flex h-11 w-11 items-center justify-center rounded-full border bg-background text-muted-foreground">
        <InboxIcon className="h-5 w-5" />
      </span>
      <p className="mt-3 text-sm font-medium text-foreground">
        {props.empty ? "Nothing here yet" : "No conversation selected"}
      </p>
      <p className="mt-1 max-w-64 text-xs leading-5 text-muted-foreground">
        {props.empty ? (
          "New email sent to your inboxes will appear in the list."
        ) : (
          <>
            Choose one from the list, or press{" "}
            <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border bg-background px-1 align-[1px] font-sans text-xs font-medium">
              /
            </kbd>{" "}
            to search.
          </>
        )}
      </p>
    </div>
  );
}

function parseId(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function parseFilter(value: string | null): ThreadFilter {
  return value === "unread" ? value : "all";
}

function threadListBase(listPath: string): string {
  return listPath.startsWith("/mailboxes/") || listPath.startsWith("/domains/")
    ? `${listPath}/threads`
    : listPath;
}
