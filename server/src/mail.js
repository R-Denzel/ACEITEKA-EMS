import nodemailer from 'nodemailer';

export const mailConfigured = () => Boolean(process.env.SMTP_HOST && process.env.MAIL_FROM);

const transport = () => {
  const port = Number(process.env.SMTP_PORT) || 587;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST, port, secure: port === 465,
    // Reset links must not cross the internet unencrypted. Turn this off only for a mail server on the same private network.
    requireTLS: port !== 465 && process.env.SMTP_ALLOW_PLAINTEXT !== 'true',
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined,
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
  });
};

export const sendPasswordReset = (user, link) => transport().sendMail({
  from: process.env.MAIL_FROM, to: user.email, subject: 'Reset your ACEITEKA password',
  text: `Hello ${user.fullName},\n\nOpen this link to choose a new password. It works once and expires after 1 hour.\n\n${link}\n\nIf you did not ask for this, ignore this email. Your password has not changed.\n\nACEITEKA Examination System\n`,
});
