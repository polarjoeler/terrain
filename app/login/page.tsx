import { headers } from "next/headers";
import { LoginForm } from "./login-form";
import { safeNext } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function Login({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const next = safeNext((await searchParams).next);
  // Radar host gets a Radar-branded sign-in; Terrain host gets Terrain's.
  const host = (await headers()).get("host") ?? "";
  const radar = host.startsWith("radar.");
  return <LoginForm radar={radar} next={next} />;
}
