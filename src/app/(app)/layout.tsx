import { Suspense } from 'react';
import { redirect } from 'next/navigation';
import { getTenantServer } from '@/lib/server/tenant';
import { LogoIcon } from '@/components/Logo';
import ClientLayout from './ClientLayout';

function WorkspaceBootShell() {
  return (
    <div className="min-h-screen w-full bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 flex flex-col">
      <header className="h-14 border-b border-zinc-200 dark:border-zinc-800/60 bg-white/80 dark:bg-zinc-950/80 px-4 sm:px-6 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2.5">
          <LogoIcon bgClass="bg-zinc-900 dark:bg-white" iconClass="text-white dark:text-zinc-950" />
          <span className="font-bold text-sm tracking-tight text-zinc-900 dark:text-white">
            PingStack
          </span>
        </div>
        <div className="h-6 w-20 rounded-md bg-zinc-200/70 dark:bg-zinc-800/70 animate-pulse" />
      </header>
      <div className="flex-1 flex flex-col items-center justify-center p-6 gap-3">
        <div className="w-7 h-7 rounded-full border-2 border-zinc-300 dark:border-zinc-700 border-t-indigo-500 animate-spin" />
        <p className="text-xs font-semibold text-zinc-600 dark:text-zinc-400">
          Loading workspace...
        </p>
      </div>
    </div>
  );
}

async function AuthenticatedAppShell({ children }: { children: React.ReactNode }) {
  const tenant = await getTenantServer();

  if (!tenant) {
    redirect('/login');
  }

  return (
    <ClientLayout tenant={tenant}>
      {children}
    </ClientLayout>
  );
}

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={<WorkspaceBootShell />}>
      <AuthenticatedAppShell>{children}</AuthenticatedAppShell>
    </Suspense>
  );
}
