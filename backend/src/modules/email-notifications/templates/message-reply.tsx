import { Hr, Text } from '@react-email/components'
import { Base, P } from './base'

/** Template key — referenced by lib/messages/reply.ts. */
export const MESSAGE_REPLY = 'message-reply'

export interface MessageReplyProps {
  /** The reply typed in Admin → Messages (plain text, line breaks kept). */
  body: string
  /** Signature line, e.g. "Sam, Mind Body Spirit". */
  signature: string
  /** Their last message, shown under the reply for context. */
  quoted?: string | null
  quotedLabel?: string | null
  preview?: string
}

export const isMessageReplyData = (data: any): data is MessageReplyProps =>
  typeof data?.body === 'string' && typeof data?.signature === 'string'

const bodyStyle = {
  fontFamily: 'Helvetica, Arial, sans-serif',
  fontSize: '15px',
  lineHeight: '1.6',
  color: '#171B14',
  whiteSpace: 'pre-wrap' as const,
  margin: '0 0 14px',
}

/** A reply typed by the team in Admin → Messages. Reply-To (set by the
 *  caller) brings the person's answer back into the same conversation. */
export const MessageReplyEmail = ({ body, signature, quoted, quotedLabel, preview }: MessageReplyProps) => (
  <Base preview={preview ?? body.replace(/\s+/g, ' ').slice(0, 120)} caption="You’re receiving this email because you contacted Mind Body Spirit.">
    <Text style={bodyStyle}>{body}</Text>
    <P muted>— {signature}</P>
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
  signature: 'Sam, Mind Body Spirit',
  quoted: 'Hey — interested in starting wholesale orders for our two Houston stores. Can you send pricing sheets?',
} as MessageReplyProps

export default MessageReplyEmail
