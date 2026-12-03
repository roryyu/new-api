import { Injectable, Optional } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import type { Socket } from 'node:net';

import { marshal, unmarshal } from '../common/json';
import { sysError } from '../common/sys-log';
import { loadEnv, type ServerEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { parseGoBool } from '../setting/config/config-manager';

interface EmailOptions {
  provider: string;
  resendKey: string;
  resendFrom: string;
  systemName: string;
  server: string;
  port: number;
  ssl: boolean;
  startTls: boolean;
  insecureSkipVerify: boolean;
  forceAuthLogin: boolean;
  account: string;
  from: string;
  token: string;
}

class SmtpConnection {
  private buffer = '';
  private readonly pending: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];

  constructor(private socket: Socket | TLSSocket) {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      let newline = this.buffer.indexOf('\r\n');
      while (newline >= 0) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 2);
        const pending = this.pending.shift();
        pending?.resolve(line);
        newline = this.buffer.indexOf('\r\n');
      }
    });
    socket.on('error', (error: Error) => {
      for (const pending of this.pending.splice(0)) pending.reject(error);
    });
    socket.on('close', () => {
      for (const pending of this.pending.splice(0)) pending.reject(new Error('SMTP connection closed'));
    });
  }

  async command(command: string, expected: number): Promise<string[]> {
    this.socket.write(`${command}\r\n`);
    const lines: string[] = [];
    for (;;) {
      const line = await this.readLine();
      lines.push(line);
      if (!/^\d{3}-/.test(line)) {
        const code = Number(line.slice(0, 3));
        if (code !== expected) throw new Error(`SMTP command failed (HTTP-style status ${code})`);
        return lines;
      }
    }
  }

  async greeting(): Promise<void> {
    const line = await this.readLine();
    if (!line.startsWith('220')) throw new Error('SMTP server rejected the connection');
  }

  writeRaw(value: string): void {
    this.socket.write(value);
  }

  readLine(): Promise<string> {
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
    });
  }
}

function parseMailbox(value: string): string | null {
  const trimmed = value.trim();
  const angled = trimmed.match(/<([^<>]+)>$/);
  const address = (angled?.[1] ?? trimmed).trim();
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(address) || /[\r\n\0]/.test(value)) return null;
  return address;
}

function mailDate(): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const date = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${days[date.getUTCDay()]}, ${pad(date.getUTCDate())} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`;
}

function randomMessagePart(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return [...randomBytes(12)].map((byte) => alphabet[byte % alphabet.length]).join('');
}

@Injectable()
export class EmailService {
  constructor(
    private readonly database: DatabaseService,
    @Optional() private readonly env: ServerEnv = loadEnv(),
  ) {}

  async send(subject: string, receiver: string, content: string): Promise<void> {
    if (/[\r\n\0]/.test(subject)) throw new Error('invalid email subject');
    const recipients = receiver.split(';').map((address) => parseMailbox(address));
    if (recipients.length === 0 || recipients.some((address) => address === null)) throw new Error('invalid email address');
    const options = await this.options();
    if (options.provider === 'resend') {
      await this.sendResend(options, subject, recipients as string[], content);
      return;
    }
    if (options.provider !== '' && options.provider !== 'smtp') throw new Error('Email sending method must be SMTP or Resend');
    await this.sendSmtp(options, subject, recipients as string[], content);
  }

  private async options(): Promise<EmailOptions> {
    const rows = await this.database.main.option.findMany({
      where: { key: { in: [
        'EmailProvider', 'ResendApiKey', 'ResendFrom', 'SystemName', 'SMTPServer', 'SMTPPort',
        'SMTPSSLEnabled', 'SMTPStartTLSEnabled', 'SMTPInsecureSkipVerify', 'SMTPForceAuthLogin',
        'SMTPAccount', 'SMTPFrom', 'SMTPToken',
      ] } },
    });
    const values = new Map(rows.map((row) => [row.key, row.value]));
    const boolean = (key: string, fallback: boolean): boolean => {
      const value = values.get(key);
      return value === undefined ? fallback : parseGoBool(value) ?? fallback;
    };
    const from = values.get('SMTPFrom') ?? '';
    for (const [key, value] of values) {
      if (key !== 'SMTPToken' && key !== 'ResendApiKey' && /[\r\n\0]/.test(value)) throw new Error(`invalid email setting: ${key}`);
    }
    if (/[\r\n\0]/.test(values.get('SMTPToken') ?? '') || /[\r\n\0]/.test(values.get('ResendApiKey') ?? '')) throw new Error('invalid email credential');
    return {
      provider: values.get('EmailProvider') ?? '',
      resendKey: values.get('ResendApiKey') ?? '',
      resendFrom: values.get('ResendFrom') ?? '',
      systemName: values.get('SystemName') ?? 'New API',
      server: values.get('SMTPServer') ?? '',
      port: Number.parseInt(values.get('SMTPPort') ?? '587', 10),
      ssl: boolean('SMTPSSLEnabled', false),
      startTls: boolean('SMTPStartTLSEnabled', this.env.smtp.startTlsEnable),
      insecureSkipVerify: boolean('SMTPInsecureSkipVerify', this.env.smtp.insecureSkipVerify),
      forceAuthLogin: boolean('SMTPForceAuthLogin', false),
      account: values.get('SMTPAccount') ?? '',
      from: from === '' ? (values.get('SMTPAccount') ?? '') : from,
      token: values.get('SMTPToken') ?? '',
    };
  }

  private async sendResend(
    options: EmailOptions,
    subject: string,
    recipients: string[],
    content: string,
  ): Promise<void> {
    const key = options.resendKey.trim();
    const sender = parseMailbox(options.resendFrom);
    if (key === '' || /[\r\n\0]/.test(key) || sender === null) throw new Error('Resend API key or sender is not configured');
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: marshal({
        from: options.systemName === '' ? sender : `${options.systemName} <${sender}>`,
        to: recipients.slice(0, 50),
        subject,
        html: content,
      }, true),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status < 200 || response.status >= 300) {
      sysError(`Resend rejected the email: status=${response.status}`);
      throw new Error(`Resend email delivery failed (HTTP ${response.status})`);
    }
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('Invalid Resend delivery response');
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 4096) throw new Error('Resend delivery response is too large');
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    let result: unknown;
    try {
      result = unmarshal(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new Error('Invalid Resend delivery response');
    }
    if (result === null || typeof result !== 'object' || typeof (result as { id?: unknown }).id !== 'string' || (result as { id: string }).id.trim() === '') {
      throw new Error('Invalid Resend delivery response');
    }
  }

  private async sendSmtp(
    options: EmailOptions,
    subject: string,
    recipients: string[],
    content: string,
  ): Promise<void> {
    if (options.server === '' && options.account === '') throw new Error('SMTP server is not configured');
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error('invalid SMTP port');
    if (!/^[^\s@]+@[^\s@]+$/.test(options.from)) throw new Error('invalid SMTP sender');
    if (options.server === '') throw new Error('SMTP server is not configured');
    let socket: Socket | TLSSocket;
    let secure = options.ssl || (options.port === 465 && !options.startTls);
    if (secure) {
      socket = tlsConnect({
        host: options.server,
        port: options.port,
        servername: options.server,
        rejectUnauthorized: !options.insecureSkipVerify,
      });
      await new Promise<void>((resolve, reject) => {
        socket.once('secureConnect', resolve);
        socket.once('error', reject);
      });
    } else {
      socket = netConnect({ host: options.server, port: options.port });
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
    }
    socket.setTimeout(20_000, () => socket.destroy(new Error('SMTP request timed out')));
    try {
      let client = new SmtpConnection(socket);
      await client.greeting();
      let extensions = await client.command(`EHLO ${process.env.HOSTNAME ?? 'localhost'}`, 250);
      if (options.startTls && !secure) {
        if (!extensions.some((line) => line.slice(4).toLowerCase().startsWith('starttls'))) throw new Error('SMTP server does not support STARTTLS');
        await client.command('STARTTLS', 220);
        const plainSocket = socket as Socket;
        const oldError = plainSocket.listeners('error');
        const oldClose = plainSocket.listeners('close');
        plainSocket.removeAllListeners('error');
        plainSocket.removeAllListeners('close');
        const tlsSocket = tlsConnect({
          socket: plainSocket,
          servername: options.server,
          rejectUnauthorized: !options.insecureSkipVerify,
        });
        plainSocket.on('error', (error: Error) => tlsSocket.destroy(error));
        plainSocket.on('close', () => tlsSocket.destroy(new Error('SMTP connection closed during STARTTLS')));
        const restorePlainListeners = (): void => {
          tlsSocket.removeAllListeners('error');
          tlsSocket.removeAllListeners('close');
          plainSocket.removeAllListeners('error');
          plainSocket.removeAllListeners('close');
          for (const listener of oldError) plainSocket.on('error', listener);
          for (const listener of oldClose) plainSocket.on('close', listener);
        };
        try {
          await new Promise<void>((resolve, reject) => {
            tlsSocket.once('secureConnect', resolve);
            tlsSocket.once('error', reject);
          });
        } catch (error) {
          restorePlainListeners();
          throw error;
        }
        restorePlainListeners();
        socket = tlsSocket;
        secure = true;
        client = new SmtpConnection(socket);
        extensions = await client.command(`EHLO ${process.env.HOSTNAME ?? 'localhost'}`, 250);
      }
      if (options.account !== '' && options.token !== '') {
        if (!secure && !['localhost', '127.0.0.1', '::1'].includes(options.server.toLowerCase())) {
          throw new Error('SMTP authentication requires a secure connection');
        }
        // `shouldUseSMTPLoginAuth`: any outlook or onmicrosoft
        // account, not only the @outlook.com domain, plus the original implementation's fixed server list.
        // The original implementation also falls back to LOGIN when a server does not advertise PLAIN, and
        // its NTLM branch needs an NTLMSSP handshake that is not ported here, so an
        // NTLM-only server still gets LOGIN attempted.
        const account = options.account.toLowerCase();
        const authLine = extensions.find((line) => line.slice(4).toLowerCase().startsWith('auth')) ?? '';
        const mechanisms = authLine
          .slice(8) // past the "250-" reply code and the "AUTH" verb, to the mechanism list
          .trim()
          .toUpperCase()
          .split(/\s+/)
          .filter((mechanism) => mechanism !== '');
        if (mechanisms.length === 0) throw new Error('SMTP server does not support authentication');
        const login = options.forceAuthLogin ||
          account.includes('outlook') ||
          account.includes('onmicrosoft') ||
          ['smtp.sendcloud.net', 'smtp.azurecomm.net'].includes(options.server.toLowerCase()) ||
          !mechanisms.includes('PLAIN');
        if (login) {
          await client.command('AUTH LOGIN', 334);
          await client.command(Buffer.from(options.account).toString('base64'), 334);
          await client.command(Buffer.from(options.token).toString('base64'), 235);
        } else {
          await client.command(`AUTH PLAIN ${Buffer.from(`\0${options.account}\0${options.token}`).toString('base64')}`, 235);
        }
      }
      await client.command(`MAIL FROM:<${options.from}>`, 250);
      for (const recipient of recipients) await client.command(`RCPT TO:<${recipient}>`, 250);
      const domain = options.from.slice(options.from.lastIndexOf('@') + 1);
      const messageId = `<${Date.now() * 1_000_000}.${randomMessagePart()}@${domain}>`;
      const subjectEncoded = `=?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`;
      const mail = `To: ${recipients.join(';')}\r\n` +
        `From: ${options.systemName} <${options.from}>\r\n` +
        `Subject: ${subjectEncoded}\r\n` +
        `Date: ${mailDate()}\r\n` +
        `Message-ID: ${messageId}\r\n` +
        'Content-Type: text/html; charset=UTF-8\r\n\r\n' +
        `${content}\r\n`;
      await client.command('DATA', 354);
      client.writeRaw(mail.replace(/^\./gm, '..') + '.\r\n');
      const final = await client.readLine();
      if (!final.startsWith('250')) throw new Error('SMTP server rejected the message');
      await client.command('QUIT', 221);
    } finally {
      socket.destroy();
    }
  }
}
