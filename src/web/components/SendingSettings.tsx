import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { fetchMailboxes, fetchSendingSettings, testSmtpRelay, updateSendingSettings } from "../api";
import { OptionGroup } from "./BlockSenderDialog";
import { SettingsBlock, SettingsHeader, SettingsPage, SettingsPanel } from "./SettingsNavigation";
import {
  API_PROVIDERS,
  DEFAULT_SMTP_PORT,
  type ApiProvider,
  type MailgunRegion,
  type RelayAuth,
  type SendMethod,
  type SendingSettings,
  type SendingSettingsInput,
  type SmtpSecurity,
} from "../../shared/sending";

interface RelayForm {
  auth: RelayAuth;
  host: string;
  port: string;
  security: SmtpSecurity;
  username: string;
  password: string;
  provider: ApiProvider;
  apiKey: string;
  domain: string;
  region: MailgunRegion;
}

function formFrom(settings: SendingSettings | undefined): RelayForm {
  return {
    auth: settings?.auth ?? "login",
    host: settings?.smtp.host ?? "",
    port: String(settings?.smtp.port ?? DEFAULT_SMTP_PORT.starttls),
    security: settings?.smtp.security ?? "starttls",
    username: settings?.smtp.username ?? "",
    password: "",
    provider: settings?.api.provider ?? "smtp2go",
    apiKey: "",
    domain: settings?.api.domain ?? "",
    region: settings?.api.region ?? "us",
  };
}

/** The fields that matter for the chosen sign-in, secrets left out, to tell whether anything changed. */
function comparable(form: RelayForm): string {
  return JSON.stringify(
    form.auth === "api_key"
      ? { auth: form.auth, provider: form.provider, domain: form.domain, region: form.region }
      : { auth: form.auth, host: form.host, port: form.port, security: form.security, username: form.username },
  );
}

const errorText = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

/** Settings > Sending: Cloudflare Email Sending or an SMTP relay. */
export function SendingSettings(props: {
  onBack: () => void;
  onOpenGeneral: () => void;
  onOpenNotifications: () => void;
  onOpenInboxes: () => void;
  onOpenContacts: () => void;
  onOpenRules: () => void;
  onOpenSpam: () => void;
  onOpenAi: () => void;
}) {
  return (
    <div className="flex h-full min-w-0 flex-col bg-canvas">
      <SettingsHeader
        active="sending"
        onBack={props.onBack}
        onOpenGeneral={props.onOpenGeneral}
        onOpenNotifications={props.onOpenNotifications}
        onOpenInboxes={props.onOpenInboxes}
        onOpenContacts={props.onOpenContacts}
        onOpenRules={props.onOpenRules}
        onOpenSpam={props.onOpenSpam}
        onOpenAi={props.onOpenAi}
      />
      <SettingsPage>
        <SendingSetting />
      </SettingsPage>
    </div>
  );
}

function SendingSetting() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ["settings", "sending"], queryFn: fetchSendingSettings });
  const mailboxes = useQuery({ queryKey: ["mailboxes"], queryFn: fetchMailboxes });

  const savedMethod = settings.data?.method ?? "cloudflare";
  const [method, setMethod] = useState<SendMethod>(savedMethod);
  const [form, setForm] = useState<RelayForm>(() => formFrom(settings.data));
  const [testTo, setTestTo] = useState("");
  const [testFrom, setTestFrom] = useState("");
  useEffect(() => {
    setMethod(settings.data?.method ?? "cloudflare");
    setForm(formFrom(settings.data));
  }, [settings.data]);
  useEffect(() => {
    if (!testFrom && mailboxes.data?.length) setTestFrom(String(mailboxes.data[0].id));
  }, [mailboxes.data, testFrom]);

  const relayInput = (): SendingSettingsInput =>
    form.auth === "api_key"
      ? {
        method: "smtp",
        auth: "api_key",
        provider: form.provider,
        api_key: form.apiKey,
        ...(form.provider === "mailgun" ? { domain: form.domain, region: form.region } : {}),
      }
      : {
        method: "smtp",
        auth: "login",
        host: form.host,
        port: Number(form.port),
        security: form.security,
        username: form.username,
        password: form.password,
      };

  const save = useMutation({
    mutationFn: updateSendingSettings,
    onSuccess: () => setForm((current) => ({ ...current, password: "", apiKey: "" })),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["settings", "sending"] }),
  });
  const test = useMutation({ mutationFn: testSmtpRelay });

  const update = (patch: Partial<RelayForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    save.reset();
    test.reset();
  };

  const chooseMethod = (next: SendMethod) => {
    setMethod(next);
    save.reset();
    test.reset();
    // Cloudflare needs no details, so it is saved right away. A relay waits for Save.
    if (next === "cloudflare" && savedMethod !== "cloudflare") save.mutate({ method: "cloudflare" });
  };

  const onSave = (event: FormEvent) => {
    event.preventDefault();
    save.mutate(relayInput());
  };

  const loading = settings.isLoading || settings.isError;
  const saved = formFrom(settings.data);
  const passwordSet = settings.data?.smtp.password_set ?? false;
  // A saved key only counts for the provider it was saved for.
  const apiKeySet = (settings.data?.api.api_key_set ?? false) && settings.data?.api.provider === form.provider;
  const provider = API_PROVIDERS.find((item) => item.id === form.provider) ?? API_PROVIDERS[0];
  const relaySaved = savedMethod === "smtp";
  const dirty =
    !relaySaved || form.password !== "" || form.apiKey !== "" || comparable(saved) !== comparable(form);
  const relayName = form.auth === "api_key" ? provider.label : form.host;

  return (
    <SettingsBlock
      id="sending-settings-heading"
      title="Sending method"
      description="How Mailroom sends replies, new emails, forwards and notification emails."
    >
      <SettingsPanel>
        <div className="px-4 py-4 sm:px-5">
          <OptionGroup<SendMethod>
            legend="Send email with"
            name="send-method"
            value={method}
            disabled={loading || save.isPending}
            onChange={chooseMethod}
            options={[
              {
                value: "cloudflare",
                label: "Cloudflare Email Sending",
                hint: settings.data && !settings.data.cloudflare_available
                  ? "Not set up on this deployment. Add the EMAIL binding to use it."
                  : "The default. Sent by Cloudflare from your onboarded domains.",
              },
              {
                value: "smtp",
                label: "SMTP relay",
                hint: "Send through your own provider, with an SMTP login or the provider's API key.",
              },
            ]}
          />
          {method === "cloudflare" && save.isError && (
            <p className="mt-2 text-xs text-destructive" role="alert">
              {errorText(save.error, "Couldn’t change the sending method")}
            </p>
          )}
        </div>

        {method === "smtp" && (
          <form className="space-y-4 border-t px-4 py-4 sm:px-5" onSubmit={onSave}>
            <Field id="relay-auth" label="Authentication">
              <Select value={form.auth} onValueChange={(value) => update({ auth: value as RelayAuth })} disabled={loading}>
                <SelectTrigger id="relay-auth" className="w-full sm:w-64">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="login">SMTP username and password</SelectItem>
                  <SelectItem value="api_key">Provider API key</SelectItem>
                </SelectContent>
              </Select>
            </Field>

            {form.auth === "api_key" ? (
              <>
                <div className="grid gap-4 sm:grid-cols-[14rem_minmax(0,1fr)]">
                  <Field id="relay-provider" label="Provider">
                    <Select
                      value={form.provider}
                      onValueChange={(value) => update({ provider: value as ApiProvider, apiKey: "" })}
                      disabled={loading}
                    >
                      <SelectTrigger id="relay-provider" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {API_PROVIDERS.map((item) => (
                          <SelectItem key={item.id} value={item.id}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field id="relay-api-key" label={provider.keyLabel}>
                    <SecretInput
                      id="relay-api-key"
                      value={form.apiKey}
                      onChange={(value) => update({ apiKey: value })}
                      placeholder={apiKeySet ? `Saved key ending in ${settings.data?.api.key_hint ?? "..."}. Type to replace it.` : ""}
                      disabled={loading}
                    />
                  </Field>
                </div>
                {form.provider === "mailgun" && (
                  <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_10rem]">
                    <Field id="relay-domain" label="Sending domain">
                      <Input
                        id="relay-domain"
                        value={form.domain}
                        onChange={(event) => update({ domain: event.target.value })}
                        placeholder="mg.example.com"
                        autoComplete="off"
                        spellCheck={false}
                        disabled={loading}
                      />
                    </Field>
                    <Field id="relay-region" label="Region">
                      <Select
                        value={form.region}
                        onValueChange={(value) => update({ region: value as MailgunRegion })}
                        disabled={loading}
                      >
                        <SelectTrigger id="relay-region" className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="us">US</SelectItem>
                          <SelectItem value="eu">EU</SelectItem>
                        </SelectContent>
                      </Select>
                    </Field>
                  </div>
                )}
                <p className="text-xs leading-5 text-muted-foreground">
                  Where to find it: {provider.hint} Sends over HTTPS, so no SMTP connection is
                  needed. Mail is sent from each inbox&rsquo;s own address, so verify those domains
                  with {provider.label}. The key is stored on your server and never shown again.
                </p>
              </>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-[minmax(0,1fr)_9rem_7rem]">
                  <Field id="smtp-host" label="Host" className="col-span-2 sm:col-span-1">
                    <Input
                      id="smtp-host"
                      value={form.host}
                      onChange={(event) => update({ host: event.target.value })}
                      placeholder="smtp.example.com"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={loading}
                    />
                  </Field>
                  <Field id="smtp-security" label="Security">
                    <Select
                      value={form.security}
                      onValueChange={(value) => {
                        const security = value as SmtpSecurity;
                        // Follow the usual port unless a custom one was typed.
                        const port = form.port === String(DEFAULT_SMTP_PORT[form.security])
                          ? String(DEFAULT_SMTP_PORT[security])
                          : form.port;
                        update({ security, port });
                      }}
                      disabled={loading}
                    >
                      <SelectTrigger id="smtp-security" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="starttls">STARTTLS</SelectItem>
                        <SelectItem value="tls">TLS</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field id="smtp-port" label="Port">
                    <Input
                      id="smtp-port"
                      inputMode="numeric"
                      value={form.port}
                      onChange={(event) => update({ port: event.target.value.replace(/\D/g, "").slice(0, 5) })}
                      disabled={loading}
                    />
                  </Field>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field id="smtp-username" label="Username">
                    <Input
                      id="smtp-username"
                      value={form.username}
                      onChange={(event) => update({ username: event.target.value })}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={loading}
                    />
                  </Field>
                  <Field id="smtp-password" label="Password">
                    <SecretInput
                      id="smtp-password"
                      value={form.password}
                      onChange={(value) => update({ password: value })}
                      placeholder={passwordSet ? "Saved. Type to replace it." : ""}
                      disabled={loading}
                    />
                  </Field>
                </div>
                <p className="text-xs leading-5 text-muted-foreground">
                  Workers can&rsquo;t connect on port 25. TLS on 465 is the most reliable; STARTTLS on
                  587 also works. Mail is sent from each inbox&rsquo;s own address, so your relay must
                  allow those domains. The password is stored on your server and never shown again.
                </p>
              </>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" size="sm" disabled={loading || save.isPending || !dirty}>
                {save.isPending ? "Saving…" : relaySaved ? "Save changes" : "Save and use this relay"}
              </Button>
              {form.auth === "login" && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={loading || test.isPending}
                  onClick={() => test.mutate(relayInput())}
                >
                  {test.isPending && !test.variables?.to ? "Checking…" : "Check sign-in"}
                </Button>
              )}
              <span className="text-xs" aria-live="polite">
                {save.isError ? (
                  <span className="text-destructive">{errorText(save.error, "Couldn’t save")}</span>
                ) : save.isSuccess ? (
                  <span className="text-muted-foreground">Saved. Mail now goes through {relayName}.</span>
                ) : null}
              </span>
            </div>

            <div className="border-t pt-4">
              <p className="text-sm font-medium text-foreground">Send a test email</p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                Uses the details above, saved or not.
              </p>
              <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                <Input
                  type="email"
                  value={testTo}
                  onChange={(event) => {
                    setTestTo(event.target.value);
                    test.reset();
                  }}
                  placeholder="you@example.com"
                  aria-label="Send the test to"
                  className="min-w-0 sm:flex-1"
                />
                <Select value={testFrom} onValueChange={setTestFrom}>
                  <SelectTrigger className="w-full sm:w-56" aria-label="Send the test from">
                    <SelectValue placeholder="From inbox" />
                  </SelectTrigger>
                  <SelectContent>
                    {(mailboxes.data ?? []).map((mailbox) => (
                      <SelectItem key={mailbox.id} value={String(mailbox.id)}>
                        {mailbox.address}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-9 shrink-0"
                  disabled={loading || test.isPending || !testTo.trim() || !testFrom}
                  onClick={() => test.mutate({ ...relayInput(), to: testTo.trim(), from_mailbox_id: Number(testFrom) })}
                >
                  {test.isPending && test.variables?.to ? "Sending…" : "Send test"}
                </Button>
              </div>
            </div>
            {(test.isError || test.isSuccess) && (
              <p
                className={test.isError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
                role={test.isError ? "alert" : "status"}
              >
                {test.isError
                  ? errorText(test.error, "The test failed")
                  : test.data?.sent
                    ? `Test email sent to ${test.variables?.to}.`
                    : "Signed in to the SMTP server."}
              </p>
            )}
          </form>
        )}
      </SettingsPanel>
    </SettingsBlock>
  );
}

function Field(props: { id: string; label: string; className?: string; children: ReactNode }) {
  return (
    <div className={`min-w-0 space-y-1.5 ${props.className ?? ""}`}>
      <label htmlFor={props.id} className="text-xs font-medium text-muted-foreground">
        {props.label}
      </label>
      {props.children}
    </div>
  );
}

/**
 * A masked field for a password or API key. It starts read-only and unlocks
 * on focus, so browsers and password managers don't fill a saved login in.
 */
function SecretInput(props: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  disabled: boolean;
}) {
  const [unlocked, setUnlocked] = useState(false);
  return (
    <Input
      id={props.id}
      type="password"
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
      onFocus={() => setUnlocked(true)}
      readOnly={!unlocked}
      placeholder={props.placeholder}
      autoComplete="new-password"
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      data-1p-ignore=""
      data-lpignore="true"
      data-bwignore=""
      data-form-type="other"
      disabled={props.disabled}
    />
  );
}
