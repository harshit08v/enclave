import React from 'react';
import Link from 'next/link';
import { BrandLogo } from '@/components/ui/BrandLogo';
import { Mail, Shield } from 'lucide-react';

export default function Footer() {
  return (
    <footer className="w-full bg-[var(--background)] border-t border-[var(--border)] pt-16 pb-12 text-[var(--text-secondary)]">
      <div className="max-w-7xl mx-auto px-6">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-10 pb-12 border-b border-[var(--border)]">
          {/* Brand Info */}
          <div className="md:col-span-4 space-y-4">
            <BrandLogo size="md" showTagline={true} />
            <p className="text-sm text-[var(--text-secondary)] max-w-sm leading-relaxed">
              Private, ephemeral, end-to-end encrypted rooms for conversations that don&apos;t need to stay.
            </p>
            <div className="text-xs font-mono text-[var(--text-muted)] pt-1 flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)]" />
              <span>End-to-End Encrypted · Ephemeral by Design · Zero Disk Retention</span>
            </div>
            <div className="pt-2 text-xs font-mono text-[var(--text-muted)] flex items-center gap-2">
              <Mail className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
              <a
                href="mailto:enclave.support.legal@gmail.com"
                className="hover:text-[var(--accent)] transition-colors text-[var(--text-secondary)]"
              >
                enclave.support.legal@gmail.com
              </a>
            </div>
          </div>

          {/* Group 1: Product */}
          <div className="md:col-span-3 space-y-3">
            <div className="text-xs font-mono uppercase tracking-wider text-[var(--text-primary)] font-semibold">
              Product
            </div>
            <ul className="space-y-2 text-xs font-mono text-[var(--text-secondary)]">
              <li>
                <Link href="/about" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  About ENCLAVE
                </Link>
              </li>
              <li>
                <Link href="/how-it-works" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  How It Works
                </Link>
              </li>
              <li>
                <Link href="/security" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Security Overview
                </Link>
              </li>
              <li>
                <Link href="/services" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Services & Solutions
                </Link>
              </li>
              <li>
                <Link href="/locations" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Global Relay Network
                </Link>
              </li>
              <li>
                <Link href="/faq" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Frequently Asked Questions
                </Link>
              </li>
            </ul>
          </div>

          {/* Group 2: Legal & Privacy */}
          <div className="md:col-span-3 space-y-3">
            <div className="text-xs font-mono uppercase tracking-wider text-[var(--text-primary)] font-semibold">
              Legal & Privacy
            </div>
            <ul className="space-y-2 text-xs font-mono text-[var(--text-secondary)]">
              <li>
                <Link href="/legal" prefetch={false} className="hover:text-[var(--accent)] font-medium text-[var(--text-primary)] transition-colors">
                  Legal Center Overview
                </Link>
              </li>
              <li>
                <Link href="/legal/privacy" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Privacy Policy
                </Link>
              </li>
              <li>
                <Link href="/legal/security" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Security Policy
                </Link>
              </li>
              <li>
                <Link href="/legal/terms" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Terms of Service
                </Link>
              </li>
              <li>
                <Link href="/legal/cookies" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Cookie Policy
                </Link>
              </li>
              <li>
                <Link href="/legal/data-retention" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Data Retention & Deletion
                </Link>
              </li>
              <li>
                <Link href="/legal/data-rights" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Account Deletion & Rights
                </Link>
              </li>
              <li>
                <Link href="/legal/acceptable-use" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Acceptable Use Policy
                </Link>
              </li>
            </ul>
          </div>

          {/* Group 3: Contact & Desk */}
          <div className="md:col-span-2 space-y-3">
            <div className="text-xs font-mono uppercase tracking-wider text-[var(--text-primary)] font-semibold">
              Contact
            </div>
            <ul className="space-y-2 text-xs font-mono text-[var(--text-secondary)]">
              <li>
                <Link href="/contact" prefetch={false} className="hover:text-[var(--accent)] font-medium text-[var(--text-primary)] transition-colors">
                  Contact Us
                </Link>
              </li>
              <li>
                <Link href="/legal/contact" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Privacy & Legal Desk
                </Link>
              </li>
              <li>
                <Link href="/legal/security-disclosure" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Vulnerability Disclosure
                </Link>
              </li>
              <li>
                <Link href="/legal/legal-requests" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Law Enforcement Requests
                </Link>
              </li>
              <li>
                <Link href="/legal/copyright" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
                  Copyright & Takedown
                </Link>
              </li>
            </ul>
          </div>
        </div>

        {/* Bottom Bar */}
        <div className="pt-8 flex flex-col sm:flex-row items-center justify-between text-xs font-mono text-[var(--text-muted)] gap-4">
          <div>
            © {new Date().getFullYear()} ENCLAVE. Private by Design. All rights reserved.
          </div>
          <div className="flex items-center space-x-6 text-[var(--text-muted)]">
            <Link href="/legal" prefetch={false} className="hover:text-[var(--accent)] transition-colors">
              Legal Center
            </Link>
            <span>·</span>
            <span>Zero server plaintext retention</span>
            <span>·</span>
            <span className="text-[var(--accent)] font-medium">AES-256-GCM + Argon2id</span>
          </div>
        </div>

        {/* Attribution */}
        <div className="pt-4 border-t border-[var(--border)] text-center text-xs font-mono text-[var(--text-muted)]">
          Designed &amp; developed by{' '}
          <a
            href="https://mavqora.vercel.app"
            target="_blank"
            rel="noopener noreferrer"
            className="text-[var(--text-secondary)] hover:text-[var(--accent)] font-semibold transition-colors underline underline-offset-2"
          >
            MAVQORA
          </a>
        </div>
      </div>
    </footer>
  );
}
