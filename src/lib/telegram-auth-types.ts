export interface TelegramCodeDelivery {
  channel: string;
  message: string;
  length?: number;
  nextChannel?: string;
  canResend: boolean;
  resendAt: number;
  expiresAt: number;
  acceptsCode: boolean;
}
export interface TelegramAuthStatus {
  step: 'idle' | 'code' | 'password' | 'qr' | 'connected' | 'error';
  mode?: 'phone' | 'qr';
  delivery?: TelegramCodeDelivery;
  qrUrl?: string;
  expiresAt?: number;
  error?: string;
  message?: string;
}
