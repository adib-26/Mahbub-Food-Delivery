import nodemailer from 'nodemailer';
import { publicAppUrl } from './config';

const transport = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 1025),
  secure: false,
  auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined,
});

const from = () => process.env.SMTP_FROM || 'no-reply@mahbub-food.local';

// Notification text includes owner- and rider-controlled values (restaurant names,
// item names, rejection notes), so it must never be interpreted as HTML.
export function escapeHtml(value: string) {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character] as string,
  );
}

export async function sendLink(to: string, subject: string, path: string) {
  const url = `${publicAppUrl()}${path}`;
  const safeUrl = escapeHtml(url);
  await transport.sendMail({
    from: from(),
    to,
    subject,
    text: `Use this link: ${url}`,
    html: `<p>Use this link to continue:</p><p><a href="${safeUrl}">${safeUrl}</a></p>`,
  });
}

export async function sendNotificationEmail(to: string, subject: string, message: string) {
  await transport.sendMail({
    from: from(),
    to,
    subject: `Mahbub · ${subject}`,
    text: message,
    html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#17211b"><p>${escapeHtml(message)}</p><p style="color:#64748b;font-size:13px">Manage your notification preferences from your Mahbub account.</p></div>`,
  });
}
