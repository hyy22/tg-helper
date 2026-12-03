import type { Metadata } from 'next';
import './globals.css';
export const metadata: Metadata = {
  title: 'Relay · Telegram 自动化工作台',
  description: '让消息流转，让信息产生价值。Telegram 消息监听与自动化处理平台。',
};
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <body>{children}</body>
    </html>
  );
}
