// The kernel's transactional email templates, shared by every email adapter (the console one and the SMTP package).
export interface RenderedEmail {
  subject: string
  text: string
  html: string
}

function render(template: string, vars: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, path: string) => {
    const parts = path.split('.')
    let cur: unknown = vars
    for (const p of parts) {
      if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
        cur = (cur as Record<string, unknown>)[p]
      } else {
        return ''
      }
    }
    return cur == null ? '' : String(cur)
  })
}

const TEMPLATES: Record<string, { subject: string; body: string }> = {
  'order-placed': {
    subject: 'Order {{orderNumber}} confirmed',
    // `orderLink` is the whole "View your order" paragraph, absent when the store has no URL to link from.
    body: `Hi {{customerName}},\n\nThank you for your order {{orderNumber}}. Total: {{totalFormatted}}.\n\nWe'll let you know when it ships.{{orderLink}}`,
  },
  'order-shipped': {
    subject: 'Order {{orderNumber}} is on its way',
    // `trackingLink` and `orderLink` are whole paragraphs, absent for an unknown carrier or a store with no URL.
    body: `Hi {{customerName}},\n\nYour order {{orderNumber}} has shipped via {{carrier}}.\nTracking: {{trackingNumber}}{{trackingLink}}\n\nIn this parcel:\n{{itemsList}}{{orderLink}}`,
  },
  welcome: {
    subject: 'Welcome to {{storeName}}',
    body: `Welcome {{customerName}}! Your account is ready.`,
  },
  'password-reset': {
    subject: 'Reset your {{storeName}} password',
    body: `Hi,\n\nSomeone asked to reset the password of your {{storeName}} account. Choose a new one by following this link within {{expiresMinutes}} minutes:\n\n{{resetUrl}}\n\nThe link works once. If you did not ask, ignore this email and your password stays as it is.`,
  },
  'verify-email': {
    subject: 'Confirm your email for {{storeName}}',
    body: `Hi,\n\nConfirm your email to finish signing up at {{storeName}} by following this link:\n\n{{verifyUrl}}\n\nThe link works once, for {{expiresHours}} hours. If you did not sign up, ignore this email.`,
  },
  'account-exists': {
    subject: 'You already have a {{storeName}} account',
    body: `Hi,\n\nSomeone tried to sign up at {{storeName}} with this email, which already has an account. Sign in:\n\n{{signInUrl}}\n\nForgot your password? Choose a new one:\n\n{{forgotUrl}}\n\nIf this was not you, ignore this email: nothing has changed.`,
  },
  'cart-abandoned': {
    subject: "Don't forget your cart at {{storeName}}",
    body: `Hi,\n\nYou left items in your cart. Pick up where you left off: {{resumeUrl}}`,
  },
  // Each link on a line of its own, so a mail client never runs the next word into it.
  'alert-confirm': {
    subject: 'Confirm your alert for {{productName}}',
    body: `Hi,\n\nYou asked {{storeName}} to email you when {{productName}} is back in stock. Confirm by following this link:\n\n{{confirmUrl}}\n\nIf you did not ask, ignore this email and you will hear nothing more.\n\nStop this alert:\n{{unsubscribeUrl}}`,
  },
  'alert-back-in-stock': {
    subject: '{{productName}} is back in stock',
    body: `Hi,\n\n{{productName}} is back in stock at {{storeName}}:\n\n{{productUrl}}\n\nThis was a one-time alert. Stop it:\n{{unsubscribeUrl}}`,
  },
  'alert-confirm-price-drop': {
    subject: 'Confirm your price alert for {{productName}}',
    body: `Hi,\n\nYou asked {{storeName}} to email you when the price of {{productName}} drops, each time it falls below the last price we told you. Confirm by following this link:\n\n{{confirmUrl}}\n\nIf you did not ask, ignore this email and you will hear nothing more.\n\nStop this alert:\n{{unsubscribeUrl}}`,
  },
  'alert-price-drop': {
    subject: 'Price drop: {{productName}} is now {{priceFormatted}}',
    body: `Hi,\n\nThe price of {{productName}} at {{storeName}} has dropped from {{previousPriceFormatted}} to {{priceFormatted}}:\n\n{{productUrl}}\n\nWe'll email you again if it drops below {{priceFormatted}}. Stop this alert:\n{{unsubscribeUrl}}`,
  },
  'newsletter-confirm': {
    subject: 'Confirm your subscription to {{storeName}}',
    body: `Hi,\n\nYou asked to join the {{storeName}} newsletter. Confirm by following this link:\n\n{{confirmUrl}}\n\nIf you did not ask, ignore this email and you will hear nothing more.\n\nUnsubscribe:\n{{unsubscribeUrl}}`,
  },
  // To the merchant: `heading` is the title, after `Resolved: ` once it has come right.
  notification: {
    subject: '[{{storeName}}] {{heading}}',
    body: `{{summary}}\n\nSeverity: {{severity}}\nAt: {{occurredAt}}\nKey: {{key}}`,
  },
}

export function renderEmailTemplate(
  template: string,
  vars: Record<string, unknown>,
): RenderedEmail {
  const t = TEMPLATES[template]
  if (!t) {
    return {
      subject: `[nymbal] ${template}`,
      text: JSON.stringify(vars),
      html: `<pre>${JSON.stringify(vars, null, 2)}</pre>`,
    }
  }
  const subject = render(t.subject, vars)
  const text = render(t.body, vars)
  const html = `<pre>${text.replace(/</g, '&lt;')}</pre>`
  return { subject, text, html }
}
