/**
 * Simple named session: pick a display name, stored in localStorage.
 * Real login is out of scope until late in the build (see the plan's cut list).
 */
const KEY = "tandem:name";
const COLORS = ["#e4572e", "#29335c", "#f3a712", "#669bbc", "#a8c686", "#8e6c8a", "#2a9d8f"];

export function getName(): string | null {
  return localStorage.getItem(KEY);
}

export function setName(name: string) {
  localStorage.setItem(KEY, name);
}

export function colorFor(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length]!;
}

export function boardIdFromUrl(): string {
  return new URLSearchParams(location.search).get("board") ?? "demo";
}
