import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { validSession } from '@/lib/security';
import Dashboard from '@/components/dashboard';
export const dynamic = 'force-dynamic';
export default async function Page() {
  if (process.env.ADMIN_PASSWORD && !validSession((await cookies()).get('tg_session')?.value || ''))
    redirect('/login');
  return <Dashboard />;
}
