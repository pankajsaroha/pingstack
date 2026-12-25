'use client';

import { useState, useEffect, useRef, useTransition } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import Link from 'next/link';
import { Loader2 } from 'lucide-react';

export default function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [authStage, setAuthStage] = useState<'idle' | 'signing_in' | 'opening_workspace'>('idle');
  const [isNavigating, startTransition] = useTransition();
  const sawPendingRef = useRef(false);
  const router = useRouter();
  const pathname = usePathname();

  const isBusy = authStage !== 'idle' || isNavigating;

  useEffect(() => {
    async function checkExistingSession() {
      try {
        const res = await fetch('/api/tenant/me', { credentials: 'include' });
        if (res.ok) {
          setAuthStage('opening_workspace');
          startTransition(() => {
            router.replace('/dashboard');
          });
        }
      } catch {}
    }
    checkExistingSession();
  }, [router]);

  // Explicit recovery if post-auth navigation transition finishes without leaving /login
  useEffect(() => {
    if (isNavigating) {
      sawPendingRef.current = true;
      return;
    }
    if (sawPendingRef.current && authStage === 'opening_workspace' && pathname === '/login') {
      const timer = window.setTimeout(() => {
        sawPendingRef.current = false;
        setAuthStage('idle');
        setError('Signed in, but could not open your workspace. Please try again.');
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, [isNavigating, authStage, pathname]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isBusy) return;
    setError('');
    setAuthStage('signing_in');

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });

      if (res.ok) {
        setAuthStage('opening_workspace');
        sawPendingRef.current = false;
        startTransition(() => {
          router.push('/dashboard');
        });
        return;
      }

      const data = await res.json().catch(() => ({}));
      setError(data.error || 'Login failed');
      setAuthStage('idle');
    } catch {
      setError('Connection error. Please try again.');
      setAuthStage('idle');
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 p-4 sm:p-6 relative overflow-hidden selection:bg-blue-100">
      <div className="absolute top-[-10%] left-[-10%] w-[40%] h-[40%] rounded-full bg-blue-100/50 blur-[100px] pointer-events-none" />
      <div className="absolute bottom-[-10%] right-[-10%] w-[40%] h-[40%] rounded-full bg-indigo-100/50 blur-[100px] pointer-events-none" />
      
      <div className="max-w-md w-full space-y-4 p-6 sm:p-8 bg-white/90 backdrop-blur-xl border border-white/60 rounded-[2rem] sm:rounded-[2.5rem] shadow-[0_20px_50px_rgba(0,0,0,0.04)] relative z-50">
        <div className="flex flex-col items-center mb-2">
          <div className="bg-black p-2 rounded-xl shadow-lg mb-4 ring-4 ring-gray-50">
            <svg className="w-5 h-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
            </svg>
          </div>
          <span className="text-xl font-black text-gray-900 tracking-tight">PingStack</span>
        </div>
        
        <div className="text-center">
          <h2 className="text-2xl font-black text-gray-900 tracking-tight">Sign in</h2>
        </div>

        <form className="mt-4 space-y-4" onSubmit={handleLogin}>
          {error && <div className="text-red-600 text-[13px] font-bold bg-red-50 p-4 rounded-xl border border-red-100">{error}</div>}
          <div className="space-y-3">
            <div>
              <label className="block text-[11px] font-black text-gray-400 uppercase tracking-widest mb-1.5 ml-1">Work Email</label>
              <input type="email" required className="block w-full rounded-2xl border border-gray-100 bg-gray-50/50 px-4 py-3 text-sm font-bold focus:bg-white focus:border-black focus:outline-none focus:ring-4 focus:ring-black/5 transition-all" placeholder="john@company.com" value={email} onChange={e => setEmail(e.target.value)} />
            </div>
            <div>
              <label className="block text-[11px] font-black text-gray-400 uppercase tracking-widest mb-1.5 ml-1">Password</label>
              <input type="password" required className="block w-full rounded-2xl border border-gray-200 bg-white/50 px-4 py-3 text-sm font-bold focus:bg-white focus:border-black focus:outline-none focus:ring-4 focus:ring-black/5 transition-all" placeholder="••••••••" value={password} onChange={e => setPassword(e.target.value)} />
              <div className="flex justify-end mt-2">
                <Link
                  href="/?auth=forgot"
                  className="text-[10px] font-black text-gray-400 hover:text-black uppercase tracking-[0.15em] transition-all cursor-pointer relative z-[100]"
                >
                  Forgot password?
                </Link>
              </div>
            </div>
          </div>
          <div className="pt-2">
            <button
              type="submit"
              disabled={isBusy}
              className="w-full flex items-center justify-center py-4 border border-transparent rounded-2xl shadow-xl text-sm font-black text-white bg-gray-900 hover:bg-black hover:scale-[1.02] active:scale-[0.98] disabled:opacity-60 disabled:hover:scale-100 disabled:cursor-not-allowed transition-all cursor-pointer border-0 outline-none"
            >
              {isBusy ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin mr-2 text-white" />
                  <span>{authStage === 'opening_workspace' || isNavigating ? 'Opening workspace...' : 'Signing in...'}</span>
                </>
              ) : (
                'Sign in'
              )}
            </button>
          </div>
          <div className="text-center text-sm mt-6 flex flex-col items-center space-y-4">
            <Link href="/register" className="font-bold text-gray-400 hover:text-gray-900 transition-colors">
              Don&apos;t have an account? <span className="text-black">Register</span>
            </Link>
            
            <div className="pt-6 border-t border-gray-50 w-full">
              <Link href="/privacy" className="text-[10px] font-black text-gray-300 hover:text-gray-600 transition-all uppercase tracking-[0.2em]">
                Privacy Terms
              </Link>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
