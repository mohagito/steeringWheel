import {
  onIdTokenChanged,
  signInWithCustomToken,
  signOut,
  type User as FirebaseUser
} from "firebase/auth";
import { auth } from "../firebase";
import type { PublicAuthProfile, User, UserRole } from "../types";

export class ClientAuthError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(message: string, statusCode: number, code: string, retryAfterSeconds?: number) {
    super(message);
    this.name = "ClientAuthError";
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function isValidRole(value: unknown): value is UserRole {
  return value === "admin" || value === "supervisor" || value === "operator";
}

function scrubLegacySessionStorage(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem("epp_current_user");
  } catch {
    // Ignore storage access restrictions
  }
}

export async function fetchPublicAuthProfiles(): Promise<PublicAuthProfile[]> {
  const response = await fetch("/api/auth/profiles", {
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-Requested-With": "XMLHttpRequest"
    },
    cache: "no-store"
  });

  const data: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ClientAuthError(
      data?.error || "Unable to load user profiles.",
      response.status,
      data?.code || "PROFILES_LOAD_FAILED"
    );
  }

  const profiles = Array.isArray(data?.profiles) ? data.profiles : [];
  return profiles
    .filter((p: any) => p && typeof p.id === "string" && typeof p.username === "string" && isValidRole(p.role))
    .map((p: any) => ({
      id: p.id,
      username: p.username,
      fullName: typeof p.fullName === "string" && p.fullName ? p.fullName : p.username,
      role: p.role as UserRole
    }));
}

export async function extractVerifiedUserFromFirebaseUser(
  fbUser: FirebaseUser | null,
  forceRefresh = false
): Promise<User | null> {
  if (!fbUser) return null;
  const tokenResult = await fbUser.getIdTokenResult(forceRefresh);
  const claims = tokenResult?.claims || {};
  if (!isValidRole(claims.role)) {
    return null;
  }
  const id =
    typeof claims.appUserId === "string" && claims.appUserId
      ? claims.appUserId
      : fbUser.uid;
  const username =
    typeof claims.username === "string" && claims.username
      ? claims.username
      : id;
  const fullName =
    typeof claims.fullName === "string" && claims.fullName
      ? claims.fullName
      : fbUser.displayName || username;

  return {
    id,
    username,
    fullName,
    role: claims.role
  };
}

export async function getAuthBearerHeaders(forceRefresh = false): Promise<Record<string, string>> {
  const fbUser = auth.currentUser;
  if (!fbUser) {
    throw new ClientAuthError("Authentication required. Please sign in.", 401, "UNAUTHENTICATED");
  }
  const idToken = await fbUser.getIdToken(forceRefresh);
  return {
    Authorization: `Bearer ${idToken}`,
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest"
  };
}

export async function signInWithServerPin(params: {
  userId?: string;
  username?: string;
  pin: string;
}): Promise<User> {
  scrubLegacySessionStorage();

  const response = await fetch("/api/auth/pin-login", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest"
    },
    body: JSON.stringify({
      userId: params.userId,
      username: params.username,
      pin: params.pin
    })
  });

  const data: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    const retryHeader = response.headers.get("Retry-After");
    const retrySeconds =
      typeof data?.retryAfterSeconds === "number"
        ? data.retryAfterSeconds
        : retryHeader
        ? Number(retryHeader) || undefined
        : undefined;
    const fallbackMessage =
      response.status === 404
        ? "Authentication API route not found (HTTP 404). Please redeploy the server."
        : response.status >= 500
        ? `Authentication server error (HTTP ${response.status}). Please check server configuration.`
        : "Invalid credentials.";
    throw new ClientAuthError(
      data?.error || fallbackMessage,
      response.status,
      data?.code || (response.status >= 500 ? "SERVER_ERROR" : "LOGIN_FAILED"),
      retrySeconds
    );
  }

  if (typeof data?.customToken !== "string" || !data.customToken) {
    throw new ClientAuthError("Server did not return a valid session token.", 500, "MISSING_CUSTOM_TOKEN");
  }

  const credential = await signInWithCustomToken(auth, data.customToken);
  const verifiedUser = await extractVerifiedUserFromFirebaseUser(credential.user, true);
  if (!verifiedUser) {
    await signOut(auth).catch(() => {});
    throw new ClientAuthError("Session claims could not be verified.", 403, "INVALID_CLAIMS");
  }
  return verifiedUser;
}

export async function verifySessionWithServer(): Promise<User | null> {
  const fbUser = auth.currentUser;
  if (!fbUser) return null;

  const headers = await getAuthBearerHeaders(false);
  const response = await fetch("/api/auth/session", {
    method: "GET",
    headers,
    cache: "no-store"
  });

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      await signOut(auth).catch(() => {});
      return null;
    }
    throw new ClientAuthError("Unable to verify session with server.", response.status, "SESSION_CHECK_FAILED");
  }

  const data: any = await response.json().catch(() => ({}));
  const session = data?.session || data?.user;
  if (!session || !isValidRole(session.role)) {
    await signOut(auth).catch(() => {});
    return null;
  }

  return {
    id: String(session.userId || session.id || fbUser.uid),
    username: String(session.username || fbUser.uid),
    fullName: String(session.fullName || fbUser.displayName || session.username || fbUser.uid),
    role: session.role
  };
}

export function subscribeToVerifiedAuthSession(
  onSessionChange: (user: User | null) => void
): () => void {
  scrubLegacySessionStorage();
  let active = true;
  let seq = 0;

  const unsubscribe = onIdTokenChanged(auth, async (fbUser) => {
    const currentSeq = ++seq;
    scrubLegacySessionStorage();

    if (!fbUser) {
      if (active && currentSeq === seq) {
        onSessionChange(null);
      }
      return;
    }

    try {
      const verified = await extractVerifiedUserFromFirebaseUser(fbUser, false);
      if (!verified) {
        await signOut(auth).catch(() => {});
        if (active && currentSeq === seq) {
          onSessionChange(null);
        }
        return;
      }

      // Cross-check token revocation against backend when available
      try {
        const serverVerified = await verifySessionWithServer();
        if (active && currentSeq === seq) {
          onSessionChange(serverVerified);
        }
      } catch {
        // Fallback to verified Firebase ID token claims if network is transiently unreachable
        if (active && currentSeq === seq) {
          onSessionChange(verified);
        }
      }
    } catch {
      if (active && currentSeq === seq) {
        onSessionChange(null);
      }
    }
  });

  return () => {
    active = false;
    unsubscribe();
  };
}

export async function signOutVerifiedSession(): Promise<void> {
  scrubLegacySessionStorage();
  try {
    if (auth.currentUser) {
      const headers = await getAuthBearerHeaders(false);
      await fetch("/api/auth/logout", {
        method: "POST",
        headers
      }).catch(() => {});
    }
  } finally {
    await signOut(auth).catch(() => {});
  }
}

export async function apiCreateUser(userData: {
  id?: string;
  username: string;
  fullName: string;
  role: UserRole;
  pin: string;
}): Promise<User> {
  const headers = await getAuthBearerHeaders(false);
  const response = await fetch("/api/auth/users", {
    method: "POST",
    headers,
    body: JSON.stringify(userData)
  });

  const data: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ClientAuthError(
      data?.error || "Failed to create user account.",
      response.status,
      data?.code || "CREATE_USER_FAILED"
    );
  }
  const profile = data?.profile || data?.user;
  return {
    id: profile.id,
    username: profile.username,
    fullName: profile.fullName,
    role: profile.role
  };
}

export async function apiUpdateUser(
  userId: string,
  updatedFields: {
    username?: string;
    fullName?: string;
    role?: UserRole;
    pin?: string;
    disabled?: boolean;
  }
): Promise<User> {
  const headers = await getAuthBearerHeaders(false);
  const response = await fetch(`/api/auth/users/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify(updatedFields)
  });

  const data: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ClientAuthError(
      data?.error || "Failed to update user account.",
      response.status,
      data?.code || "UPDATE_USER_FAILED"
    );
  }
  const profile = data?.profile || data?.user;
  return {
    id: profile.id,
    username: profile.username,
    fullName: profile.fullName,
    role: profile.role
  };
}

export async function apiDeleteUser(userId: string): Promise<void> {
  const headers = await getAuthBearerHeaders(false);
  const response = await fetch(`/api/auth/users/${encodeURIComponent(userId)}`, {
    method: "DELETE",
    headers
  });

  const data: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ClientAuthError(
      data?.error || "Failed to delete user account.",
      response.status,
      data?.code || "DELETE_USER_FAILED"
    );
  }
}
