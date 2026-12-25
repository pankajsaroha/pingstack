import { LogoIcon } from '@/components/Logo';

export default function RootLoading() {
  return (
    <div className="min-h-screen w-full bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 flex flex-col items-center justify-center p-6">
      <div className="flex flex-col items-center gap-3">
        <LogoIcon bgClass="bg-zinc-900 dark:bg-white" iconClass="text-white dark:text-zinc-950" />
        <div className="flex items-center gap-2 text-xs font-semibold text-zinc-600 dark:text-zinc-400">
          <span className="w-3.5 h-3.5 rounded-full border-2 border-zinc-300 dark:border-zinc-700 border-t-indigo-500 animate-spin" />
          <span>Opening PingStack...</span>
        </div>
      </div>
    </div>
  );
}
