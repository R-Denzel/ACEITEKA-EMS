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

// Times are written for readers in East Africa, whatever time zone the server runs in.
const when = (date) => `${new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Africa/Nairobi' }).format(date)} (East Africa Time)`;

// Document titles are left out on purpose: email is less private than the room.
export const sendDataRoomAccess = (user, room, member) => {
  const papers = room.kind === 'EXAM_MATERIALS';
  const where = papers
    ? `You have been named as someone who may download approved exam papers for ${room.session ? `${room.session.name} ${room.session.year}` : 'an examination session'}. Sign in and open the Printing Dashboard:\n\n${process.env.CLIENT_URL}/printer`
    : `You have been given access to the data room "${room.name}". Sign in and open it from Data Rooms:\n\n${process.env.CLIENT_URL}/data-rooms/${room.id}`;
  const times = [
    room.opensAt > new Date() && `It opens on ${when(room.opensAt)}.`,
    room.closesAt && `It closes on ${when(room.closesAt)}.`,
    member.expiresAt && `Your access ends on ${when(member.expiresAt)}.`,
  ].filter(Boolean).join('\n');
  return transport().sendMail({
    from: process.env.MAIL_FROM, to: user.email, subject: papers ? 'You have been named to download exam papers' : 'You have been given access to a data room',
    text: `Hello ${user.fullName},\n\n${where}\n\n${times ? `${times}\n\n` : ''}The documents are confidential and every opening is recorded. Do not forward this email.\n\nACEITEKA Examination System\n`,
  });
};
