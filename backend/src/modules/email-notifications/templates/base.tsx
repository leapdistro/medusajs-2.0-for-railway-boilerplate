import {
  Html,
  Body,
  Container,
  Preview,
  Tailwind,
  Head,
  Section,
  Text,
  Hr,
  Img,
  Link,
} from '@react-email/components'
import * as React from 'react'

interface BaseProps {
  preview?: string
  children: React.ReactNode
  /** The small line under the card. Defaults to the wholesale-account one. */
  caption?: string
}

/**
 * MBS-branded email shell. All transactional templates wrap their content
 * here so wordmark / colors / typography stay consistent.
 *
 * Logo URL is the storefront's hosted PNG (Outlook 2019+ doesn't render
 * SVG reliably). Width auto-scales from the 2x source so the rendered
 * 56px-tall display stays crisp on retina.
 *
 * Email-client constraints we work within:
 *   - Inline-friendly styles only (Tailwind plugin handles inlining).
 *   - Web-safe fonts only (no @font-face / Google Fonts).
 *   - Tables / Sections instead of flex for layout.
 *   - No rounded corners — matches the brand's sharp-edge rule.
 */
const LOGO_URL = `${process.env.STOREFRONT_URL || 'https://mbs-storefront-blue.vercel.app'}/logos/mbsblack.png`
const STOREFRONT_BASE = process.env.STOREFRONT_URL || 'https://mbs-storefront-blue.vercel.app'

export const Base: React.FC<BaseProps> = ({ preview, children, caption }) => {
  return (
    <Html>
      {/* Force-light rendering — opts out of Apple Mail iOS / Outlook
        * dark-mode auto-inversion. Without these, clients that detect
        * a light theme "helpfully" invert the body to dark while
        * leaving images alone → the black PNG logo ends up on a dark
        * background and disappears. Both meta names are intentional:
        * `color-scheme` is the modern web standard, `supported-
        * color-schemes` is Outlook 2019+'s recognised variant. */}
      <Head>
        <meta name="color-scheme" content="light only" />
        <meta name="supported-color-schemes" content="light only" />
      </Head>
      <Preview>{preview}</Preview>
      <Tailwind>
        <Body
          className="my-auto mx-auto"
          style={{
            backgroundColor: '#FFF9ED', /* --mbs-paper */
            fontFamily: 'Helvetica, Arial, sans-serif',
            margin: 0,
            padding: '24px 12px',
          }}
        >
          <Container
            className="mx-auto max-w-[560px] w-full overflow-hidden"
            style={{
              backgroundColor: '#FFFDF7', /* card */
              border: '1.5px solid #171B14', /* ink */
              borderRadius: '7px',
            }}
          >
            {/* Header: centered logo on the sage band, ink rule below. */}
            <Section
              style={{
                padding: '36px 24px 24px',
                textAlign: 'center',
                backgroundColor: '#DCE8D7', /* sage */
              }}
            >
              <Img
                src={LOGO_URL}
                alt="Mind Body Spirit"
                height="56"
                style={{ display: 'block', margin: '0 auto', height: '56px', width: 'auto' }}
              />
              <Text
                style={{
                  margin: '12px 0 0',
                  fontFamily: 'Helvetica, Arial, sans-serif',
                  fontSize: '10px',
                  fontWeight: 700,
                  letterSpacing: '0.32em',
                  color: '#414738', /* --mbs-mute */
                  textTransform: 'uppercase',
                }}
              >
                Premium Cannabis · Wholesale
              </Text>
            </Section>

            {/* Ink rule — separates the sage header from content. */}
            <div style={{ height: '2px', backgroundColor: '#171B14' }} />

            {/* Content area — templates render here. */}
            <Section style={{ padding: '32px 32px 24px' }}>
              <div className="max-w-full break-words">
                {children}
              </div>
            </Section>

            {/* Brand footer band: city and state only (owner, 2026-12-02, over the KAJA DBA-address note) + contact + compliance. */}
            <div style={{ height: '1px', backgroundColor: '#DDD7C4' }} />
            <Section
              style={{
                padding: '20px 32px 28px',
                backgroundColor: '#FFF9ED', /* paper background for visual separation */
                textAlign: 'center',
              }}
            >
              <Text
                style={{
                  margin: 0,
                  fontFamily: 'Helvetica, Arial, sans-serif',
                  fontSize: '11px',
                  fontWeight: 700,
                  letterSpacing: '0.18em',
                  color: '#171B14', /* --mbs-ink */
                  textTransform: 'uppercase',
                }}
              >
                Mind Body Spirit
              </Text>
              <Text
                style={{
                  margin: '6px 0 0',
                  fontFamily: 'Helvetica, Arial, sans-serif',
                  fontSize: '11px',
                  color: '#414738',
                  lineHeight: '1.5',
                }}
              >
                Stafford, TX
              </Text>
              <Text
                style={{
                  margin: '12px 0 0',
                  fontFamily: 'Helvetica, Arial, sans-serif',
                  fontSize: '11px',
                  color: '#414738',
                }}
              >
                <Link
                  href={`mailto:wholesale@hempmbs.com`}
                  style={{ color: '#171B14', textDecoration: 'underline', fontWeight: 600 }}
                >
                  wholesale@hempmbs.com
                </Link>
                {' · '}
                <Link
                  href={STOREFRONT_BASE}
                  style={{ color: '#171B14', textDecoration: 'underline', fontWeight: 600 }}
                >
                  hempmbs.com
                </Link>
              </Text>
              <Text
                style={{
                  margin: '14px 0 0',
                  fontFamily: 'Helvetica, Arial, sans-serif',
                  fontSize: '10px',
                  color: '#414738',
                  fontStyle: 'italic',
                  lineHeight: '1.5',
                }}
              >
                Hemp-derived · 2018 Farm Bill compliant · For licensed retailers only
              </Text>
            </Section>
          </Container>

          {/* Outer caption below the card — tiny "Why am I getting this?" line. */}
          <Container className="mx-auto max-w-[560px] w-full">
            <Text
              style={{
                margin: '12px auto 0',
                fontFamily: 'Helvetica, Arial, sans-serif',
                fontSize: '10px',
                color: '#414738',
                textAlign: 'center',
                lineHeight: '1.5',
              }}
            >
              {caption ?? <>You&rsquo;re receiving this transactional email because you applied for or hold a Mind Body Spirit wholesale account.</>}
            </Text>
          </Container>
        </Body>
      </Tailwind>
    </Html>
  )
}

/* ───────────────────── Reusable atoms used by templates ────────────────── */

/** Big headline — used as the first element of each template body. */
export const Headline: React.FC<{ children: React.ReactNode; accent?: string }> = ({ children, accent }) => (
  <Text
    style={{
      margin: '0 0 16px',
      fontFamily: 'Fraunces, Georgia, serif',
      fontSize: '30px',
      fontWeight: 800,
      lineHeight: '1.1',
      letterSpacing: '-0.03em',
      color: '#171B14',
    }}
  >
    {children}
    {accent && <span style={{ backgroundColor: '#FFE6B8', padding: '0 4px' }}> {accent}</span>}
  </Text>
)

/** Paragraph styled for body copy — generous line-height, ink color. */
export const P: React.FC<{ children: React.ReactNode; muted?: boolean }> = ({ children, muted }) => (
  <Text
    style={{
      margin: '0 0 14px',
      fontFamily: 'Helvetica, Arial, sans-serif',
      fontSize: '15px',
      lineHeight: '1.6',
      color: muted ? '#414738' : '#171B14',
    }}
  >
    {children}
  </Text>
)

/** Primary CTA button — butter pill with an ink border (matches site .btn-primary). */
export const PrimaryButton: React.FC<{ href: string; children: React.ReactNode }> = ({ href, children }) => (
  <table role="presentation" cellPadding={0} cellSpacing={0} border={0} style={{ width: '100%', margin: '8px 0 16px' }}>
    <tbody>
      <tr>
        <td align="center">
          <a
            href={href}
            style={{
              display: 'inline-block',
              backgroundColor: '#FFE6B8', /* butter */
              color: '#171B14',
              fontFamily: 'Helvetica, Arial, sans-serif',
              fontSize: '16px',
              fontWeight: 700,
              letterSpacing: '-0.01em',
              padding: '15px 34px',
              border: '2.5px solid #171B14',
              textDecoration: 'none',
              borderRadius: '999px',
            }}
          >
            {children}
          </a>
        </td>
      </tr>
    </tbody>
  </table>
)
