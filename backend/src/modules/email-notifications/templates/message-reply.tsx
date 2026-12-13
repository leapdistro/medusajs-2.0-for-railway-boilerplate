import { Hr, Img, Link, Text } from '@react-email/components'
import { Base } from './base'
import type { Signature } from '../../../lib/messages/signature'

/** Template key — referenced by lib/messages/reply.ts. */
export const MESSAGE_REPLY = 'message-reply'

export interface MessageReplyProps {
  /** The reply typed in Admin → Messages (plain text, line breaks kept). */
  body: string
  /** lib/messages/signature.ts: the sender's own lines + the company's. */
  signature: Signature
  /** Their last message, shown under the reply for context. */
  quoted?: string | null
  quotedLabel?: string | null
  preview?: string
}

export const isMessageReplyData = (data: any): data is MessageReplyProps =>
  typeof data?.body === 'string' && typeof data?.signature === 'object' && data.signature !== null

const bodyStyle = {
  fontFamily: 'Helvetica, Arial, sans-serif',
  fontSize: '15px',
  lineHeight: '1.6',
  color: '#171B14',
  whiteSpace: 'pre-wrap' as const,
  margin: '0 0 14px',
}

const INK = '#171B14'
const MUTE = '#414738'
const sigText = { fontFamily: 'Helvetica, Arial, sans-serif', margin: 0, color: INK, fontSize: '13px', lineHeight: '1.5' }
const sigLink = { color: INK, textDecoration: 'none' }
/** The brand leaf as a small PNG (email clients don't show SVG). */
const LEAF_URL = `${(process.env.STOREFRONT_URL || 'https://www.hempmbs.com').replace(/\/+$/, '')}/logos/leaf-mark-email.png`

/** Sign-off, the sender's lines, then the company block beside the leaf.
 *  Tables, not flex: Outlook and Gmail ignore flex. */
const SignatureBlock = ({ s }: { s: Signature }) => {
  const c = s.company
  return (
    <>
      {s.signoff ? <Text style={{ ...bodyStyle, margin: '0 0 14px' }}>{s.signoff}</Text> : null}
      <Text style={{ ...sigText, fontSize: '15px', fontWeight: 700 }}>{s.name || `The ${c.company} team`}</Text>
      {s.title ? <Text style={{ ...sigText, color: MUTE }}>{s.title}</Text> : null}
      {s.phone ? (
        <Text style={{ ...sigText, color: MUTE }}>
          Direct: <Link href={`tel:${s.phone.replace(/[^\d+]/g, '')}`} style={sigLink}>{s.phone}</Link>
        </Text>
      ) : null}
      <table role="presentation" cellPadding={0} cellSpacing={0} style={{ marginTop: '16px', borderCollapse: 'collapse' }}>
        <tbody>
          <tr>
            <td style={{ verticalAlign: 'top', paddingRight: '12px', borderRight: '2px solid #DCE8D7' }}>
              <Img src={LEAF_URL} alt="" width="34" height="32" style={{ display: 'block', width: '34px', height: '32px' }} />
            </td>
            <td style={{ verticalAlign: 'top', paddingLeft: '12px' }}>
              <Text style={{ ...sigText, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', fontSize: '12px' }}>
                {c.company}
              </Text>
              <Text style={{ ...sigText, color: MUTE, fontSize: '12px' }}>
                {c.phone ? <><Link href={`tel:${c.phone.replace(/[^\d+]/g, '')}`} style={sigLink}>{c.phone}</Link>{' · '}</> : null}
                <Link href={c.websiteUrl} style={sigLink}>{c.website}</Link>
                {' · '}
                <Link href={`mailto:${c.email}`} style={sigLink}>{c.email}</Link>
              </Text>
              <Text style={{ ...sigText, color: MUTE, fontSize: '12px' }}>{c.location}</Text>
              <Text style={{ ...sigText, fontSize: '12px', marginTop: '6px' }}>
                <Link href={c.applyUrl} style={{ color: INK, fontWeight: 700, textDecoration: 'underline' }}>Apply for wholesale →</Link>
              </Text>
            </td>
          </tr>
        </tbody>
      </table>
    </>
  )
}

/** A reply typed by the team in Admin → Messages. Reply-To (set by the
 *  caller) brings the person's answer back into the same conversation. */
export const MessageReplyEmail = ({ body, signature, quoted, quotedLabel, preview }: MessageReplyProps) => (
  <Base preview={preview ?? body.replace(/\s+/g, ' ').slice(0, 120)} caption="You’re receiving this email because you contacted Mind Body Spirit.">
    <Text style={bodyStyle}>{body}</Text>
    <SignatureBlock s={signature} />
    {quoted ? (
      <>
        <Hr style={{ border: 0, borderTop: '1px solid #DDD7C4', margin: '24px 0 14px' }} />
        <Text style={{ ...bodyStyle, fontSize: '12px', color: '#414738', margin: '0 0 6px', fontWeight: 600 }}>
          {quotedLabel ?? 'You wrote:'}
        </Text>
        <Text style={{ ...bodyStyle, fontSize: '13px', color: '#414738', borderLeft: '3px solid #DDD7C4', paddingLeft: '12px' }}>
          {quoted}
        </Text>
      </>
    ) : null}
  </Base>
)

MessageReplyEmail.PreviewProps = {
  body: 'Hi Jordan,\n\nThanks for reaching out. Our wholesale price sheet is attached to your account once approved — you can apply at hempmbs.com/apply.\n\nHappy to help with anything else.',
  signature: {
    signoff: 'Thanks,', name: 'Sam Momin', title: 'Wholesale Manager', phone: '',
    company: {
      company: 'Mind Body Spirit', location: 'Stafford, TX', phone: '1-888-618-0533', email: 'wholesale@hempmbs.com',
      website: 'hempmbs.com', websiteUrl: 'https://www.hempmbs.com', applyUrl: 'https://www.hempmbs.com/apply',
    },
  },
  quoted: 'Hey — interested in starting wholesale orders for our two Houston stores. Can you send pricing sheets?',
} as MessageReplyProps

export default MessageReplyEmail
