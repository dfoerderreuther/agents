import { createAuthClient } from "better-auth/react";
import { adminClient, inferAdditionalFields, usernameClient } from "better-auth/client/plugins";

// Same origin: Vite (or your reverse proxy) forwards /api/auth to the auth service.
export const authClient = createAuthClient({
  baseURL: window.location.origin,
  plugins: [
    usernameClient(),
    adminClient(),
    inferAdditionalFields({ user: { mustChangePassword: { type: "boolean", required: false } } }),
  ],
});

export const { useSession, signIn, signOut } = authClient;

export interface SessionUser {
  id: string;
  name: string;
  email: string;
  username?: string | null;
  role?: string | null;
  mustChangePassword?: boolean | null;
}
