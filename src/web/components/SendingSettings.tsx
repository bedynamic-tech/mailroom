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
  DEFAULT_SMTP_PORT,
  type SendMethod,
  type SendingSettings,
  type SmtpSecurity,
} from "../../shared/sending";

interface SmtpForm {
  host: string;
  port: string;
  security: SmtpSecurity;
  username: string;
  password: string;
  apiKey: string;
}

function formFrom(settings: SendingSettings | undefined): SmtpForm {
  return {
    host: settings?.smtp.host ?? "",
    port: String(settings?.smtp.port ?? DEFAULT_SMTP_PORT.starttls),
    security: settings?.smtp.security ?? "starttls",
    username: settings?.smtp.username ?? "",
    password: "",
    apiKey: "",
  };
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
  const [form, setForm] = useState<SmtpForm>(() => formFrom(settings.data));
  const [testTo, setTestTo] = useState("");
  const [testFrom, setTestFrom] = useState("");
  useEffect(() => {
    setMethod(settings.data?.method ?? "cloudflare");
    setForm(formFrom(settings.data));
  }, [settings.data]);
  useEffect(() => {
    if (!testFrom && mailboxes.data?.length) setTestFrom(String(mailboxes.data[0].id));
  }, [mailboxes.data, testFrom]);

  const relayInput = () =>
    method === "smtp2go" ? { method: "smtp2go" as const, api_key: form.apiKey } : smtpInput();

  const smtpInput = () => ({
    method: "smtp" as const,
    host: form.host,
    port: Number(form.port),
    security: form.security,
    username: form.username,
    password: form.password,
  });

  const save = useMutation({
    mutationFn: updateSendingSettings,
    onSuccess: () => setForm((current) => ({ ...current, password: "", apiKey: "" })),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["settings", "sending"] }),
  });
  const test = useMutation({ mutationFn: testSmtpRelay });

  const update = (patch: Partial<SmtpForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    save.reset();
    test.reset();
  };

  const chooseMethod = (next: SendMethod) => {
    setMethod(next);
    save.reset();
    test.reset();
    // Cloudflare needs no details, so it is saved right away. SMTP waits for Save.
    if (next === "cloudflare" && savedMethod !== "cloudflare") save.mutate({ method: "cloudflare" });
  };

  const onSave = (event: FormEvent) => {
    event.preventDefault();
    save.mutate(relayInput());
  };

  const loading = settings.isLoading || settings.isError;
  const passwordSet = settings.data?.smtp.password_set ?? false;
  const apiKeySet = settings.data?.smtp2go.api_key_set ?? false;
  const relaySaved = savedMethod === method;
  const dirty = method === "smtp2go"
    ? !relaySaved || form.apiKey !== ""
    : !relaySaved ||
      form.password !== "" ||
      JSON.stringify({ ...formFrom(settings.data), password: "", apiKey: "" }) !==
        JSON.stringify({ ...form, password: "", apiKey: "" });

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
                value: "smtp2go",
                label: "SMTP2GO API key",
                hint: "Send through SMTP2GO over HTTPS with an API key. No SMTP connection needed.",
              },
              {
                value: "smtp",
                label: "SMTP relay",
                hint: "Send through your own provider, such as Postmark, Mailgun, SES or Microsoft 365.",
              },
            ]}
          />
          {method === "cloudflare" && save.isError && (
            <p className="mt-2 text-xs text-destructive" role="alert">
              {errorText(save.error, "Couldn’t change the sending method")}
            </p>
          )}
        </div>

        {method !== "cloudflare" && (
          <form className="space-y-4 border-t px-4 py-4 sm:px-5" onSubmit={onSave}>
            {method === "smtp2go" ? (
              <>
                <Field id="smtp2go-api-key" label="API key">
                  <Input
                    id="smtp2go-api-key"
                    type="password"
                    value={form.apiKey}
                    onChange={(event) => update({ apiKey: event.target.value })}
                    placeholder={apiKeySet ? "Saved. Type to replace it." : "api-..."}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={loading}
                  />
                </Field>
                <p className="text-xs leading-5 text-muted-foreground">
                  Create a key in SMTP2GO under Sending &gt; API Keys with permission to send email.
                  Mail is sent from each inbox&rsquo;s own address, so verify those domains in SMTP2GO.
                  The key is stored on your server and never shown again.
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
                <Input
                  id="smtp-password"
                  type="password"
                  value={form.password}
                  onChange={(event) => update({ password: event.target.value })}
                  placeholder={passwordSet ? "Saved. Type to replace it." : ""}
                  autoComplete="new-password"
                  disabled={loading}
                />
              </Field>
            </div>
            <p className="text-xs leading-5 text-muted-foreground">
              Workers can&rsquo;t connect on port 25. TLS on 465 is the most reliable; STARTTLS on 587 also works. Mail
              is sent from each inbox&rsquo;s own address, so your relay must allow those domains.
              The password is stored on your server and never shown again.
            </p>
            </>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" size="sm" disabled={loading || save.isPending || !dirty}>
                {save.isPending
                  ? "Saving…"
                  : relaySaved
                    ? "Save changes"
                    : method === "smtp2go" ? "Save and use SMTP2GO" : "Save and use SMTP"}
              </Button>
              {method === "smtp" && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={loading || test.isPending}
                  onClick={() => test.mutate(smtpInput())}
                >
                  {test.isPending && !test.variables?.to ? "Checking…" : "Check sign-in"}
                </Button>
              )}
              <span className="text-xs" aria-live="polite">
                {save.isError ? (
                  <span className="text-destructive">{errorText(save.error, "Couldn’t save")}</span>
                ) : save.isSuccess ? (
                  <span className="text-muted-foreground">
                    Saved. Mail now goes through {method === "smtp2go" ? "SMTP2GO" : form.host}.
                  </span>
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
