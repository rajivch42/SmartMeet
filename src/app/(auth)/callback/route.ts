import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

export async function GET(request: NextRequest) {
  const requestUrl = new URL(request.url);
  const code = requestUrl.searchParams.get('code');
  const queryNext = requestUrl.searchParams.get('next');
  const cookieNext = request.cookies.get('auth_next')?.value;
  const rawNext = queryNext || (cookieNext ? decodeURIComponent(cookieNext) : '') || '/dashboard';
  const safeNext = rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : '/dashboard';

  if (code) {
    const cookieJar = new Map<string, string>();
    request.cookies.getAll().forEach((c) => cookieJar.set(c.name, c.value));
    const cookiesToSet: Array<{ name: string; value: string; options: CookieOptions }> = [];

    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookies: {
          get(name: string) {
            return cookieJar.get(name);
          },
          set(name: string, value: string, options: CookieOptions) {
            cookieJar.set(name, value);
            cookiesToSet.push({ name, value, options });
          },
          remove(name: string, options: CookieOptions) {
            cookieJar.delete(name);
            cookiesToSet.push({ name, value: '', options });
          },
        },
      }
    );

    const { data, error } = await supabase.auth.exchangeCodeForSession(code);

    if (!error && data?.session) {
      const user = data.session.user;
      const providerToken = data.session.provider_token;
      const providerRefreshToken = data.session.provider_refresh_token;

      // If Google OAuth returned provider tokens for Google Calendar, persist them
      if (providerToken && user) {
        try {
          await supabase
            .from('integrations')
            .upsert({
              user_id: user.id,
              provider: 'google_calendar',
              access_token: providerToken,
              refresh_token: providerRefreshToken || null,
              is_active: true,
              updated_at: new Date().toISOString(),
            }, { onConflict: 'user_id,provider' });
        } catch (err) {
          console.warn('[AUTH_CALLBACK] Failed to persist Google integration token:', err);
        }
      }

      const response = NextResponse.redirect(new URL(safeNext, requestUrl.origin));
      cookiesToSet.forEach(({ name, value, options }) => {
        response.cookies.set({ name, value, ...options });
      });
      response.cookies.set({ name: 'auth_next', value: '', path: '/', maxAge: 0 });
      return response;
    }
  }

  // Return to login with error if exchange failed
  const errorResponse = NextResponse.redirect(new URL('/login?error=auth_failed', requestUrl.origin));
  errorResponse.cookies.set({ name: 'auth_next', value: '', path: '/', maxAge: 0 });
  return errorResponse;
}
