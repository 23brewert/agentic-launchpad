import { createContext, useContext } from "react";
import type { Me, RoleBinding } from "../api.js";
import { isPlatformAdmin } from "./model.js";

export interface PortalSession {
  me: Me;
  bindings: RoleBinding[];
  isPlatformAdmin: boolean;
}

export function makeSession(me: Me, bindings: RoleBinding[]): PortalSession {
  return { me, bindings, isPlatformAdmin: isPlatformAdmin(bindings) };
}

export const SessionContext = createContext<PortalSession | undefined>(undefined);

/** The signed-in user and their role bindings. Only valid inside the signed-in portal. */
export function useSession(): PortalSession {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession outside the signed-in portal");
  return session;
}
