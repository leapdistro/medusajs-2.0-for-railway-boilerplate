import { Button, Heading, Input, Label, Text, toast } from "@medusajs/ui"
import { useEffect, useState } from "react"

/**
 * "My email signature" (MBS Settings → Contact Info): the signed-in
 * admin's own lines on replies sent from Admin → Messages, with a preview
 * that includes the shared company lines. Saved on their user through
 * /admin/mbs/message-signature (lib/messages/signature.ts).
 */

type Personal = { signoff: string; name: string; title: string; phone: string }
export type SignatureState = {
  signature: Personal
  saved: boolean
  defaults: { signoff: string; name: string }
  company: { company: string; location: string; phone: string | null; email: string; website: string; applyUrl: string }
}

async function call(body?: Personal): Promise<SignatureState> {
  const res = await fetch("/admin/mbs/message-signature", {
    method: body ? "POST" : "GET",
    credentials: "include",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(typeof json?.message === "string" ? json.message : `Request failed (${res.status})`)
  return json as SignatureState
}

export const loadSignature = () => call()

/** `contact`: the Contact Info fields as currently typed, so the preview
 *  follows them before they're saved. */
export const MessageSignatureForm = ({ contact }: { contact?: { phone?: string; email?: string } }) => {
  const [state, setState] = useState<SignatureState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [form, setForm] = useState<Personal>({ signoff: "", name: "", title: "", phone: "" })
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    call().then((s) => { setState(s); setForm(s.signature) }).catch((e) => setError(e?.message ?? "Couldn't load your signature"))
  }, [])

  const save = async () => {
    setSaving(true)
    try {
      const s = await call(form)
      setState(s)
      setForm(s.signature)
      toast.success("Signature saved")
    } catch (e: any) {
      toast.error(e?.message ?? "Couldn't save the signature")
    } finally {
      setSaving(false)
    }
  }
  const set = (k: keyof Personal) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }))
  const dirty = !!state && (Object.keys(form) as (keyof Personal)[]).some((k) => form[k] !== state.signature[k])

  const c = state?.company
  const phone = contact ? (contact.phone?.trim() || null) : c?.phone ?? null
  const email = contact ? (contact.email?.trim() || "wholesale@hempmbs.com") : c?.email

  return (
    <div className="flex flex-col gap-4 max-w-xl">
      <div>
        <Heading level="h2">My email signature</Heading>
        <Text size="small" className="text-ui-fg-subtle">
          Added under every reply you send from Admin → Messages. Each admin has their own. The company lines underneath
          use the support phone and email above.
        </Text>
      </div>
      {error ? <Text size="small" className="text-ui-fg-error">{error}</Text> : null}
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <Label size="small">Sign-off</Label>
          <Input value={form.signoff} onChange={set("signoff")} placeholder={state?.defaults.signoff} />
        </div>
        <div className="flex flex-col gap-1">
          <Label size="small">Name</Label>
          <Input value={form.name} onChange={set("name")} placeholder={state?.defaults.name || "Your name"} />
        </div>
        <div className="flex flex-col gap-1">
          <Label size="small">Title (optional)</Label>
          <Input value={form.title} onChange={set("title")} placeholder="e.g. Wholesale Manager" />
        </div>
        <div className="flex flex-col gap-1">
          <Label size="small">Direct phone (optional)</Label>
          <Input value={form.phone} onChange={set("phone")} placeholder="Blank = only the company number" />
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <Label size="small">Preview</Label>
        <div className="rounded-lg border border-ui-border-base bg-ui-bg-base px-4 py-3">
          {form.signoff ? <Text size="small" className="mb-3">{form.signoff}</Text> : null}
          <Text size="small" weight="plus">{form.name || state?.defaults.name || "The Mind Body Spirit team"}</Text>
          {form.title ? <Text size="small" className="text-ui-fg-subtle">{form.title}</Text> : null}
          {form.phone ? <Text size="small" className="text-ui-fg-subtle">Direct: {form.phone}</Text> : null}
          {c ? (
            <div className="mt-3 pl-3" style={{ borderLeft: "2px solid #DCE8D7" }}>
              <Text size="xsmall" weight="plus" className="uppercase">{c.company}</Text>
              <Text size="xsmall" className="text-ui-fg-subtle">{[phone, c.website, email].filter(Boolean).join(" · ")}</Text>
              <Text size="xsmall" className="text-ui-fg-subtle">{c.location}</Text>
              <Text size="xsmall" weight="plus" className="underline">Apply for wholesale →</Text>
            </div>
          ) : null}
        </div>
      </div>

      <div>
        <Button variant="primary" onClick={save} isLoading={saving} disabled={!state || (!dirty && state.saved)}>
          Save My Signature
        </Button>
      </div>
    </div>
  )
}
