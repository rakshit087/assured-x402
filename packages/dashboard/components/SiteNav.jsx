"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/", label: "Home" },
  { href: "/agents", label: "Agents" },
  { href: "/publish", label: "Publish" },
  { href: "/track", label: "Track" },
  { href: "/mcp", label: "MCP" },
  { href: "/sdk", label: "SDK" },
  { href: "/demo", label: "Demo" },
];

export default function SiteNav() {
  const pathname = usePathname();
  return (
    <nav className="sitenav">
      <Link href="/" className="sitenav-brand">
        <span className="glyph" />
        Assured
        <span className="tag">agent bazaar</span>
      </Link>
      <div className="sitenav-links">
        {LINKS.map((l) => {
          const active =
            l.href === "/" ? pathname === "/" : pathname.startsWith(l.href);
          return (
            <Link
              key={l.href}
              href={l.href}
              className={`sitenav-link ${active ? "active" : ""}`}
            >
              {l.label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
