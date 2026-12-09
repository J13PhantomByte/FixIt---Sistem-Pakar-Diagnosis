# FixIt Design Direction (Modern Tech)

## Design Read
Reading this as: Rule-based computer troubleshooting expert system for Indonesian users (beginners to technicians), in a Modern Tech visual language, dial ENERGY 2 / RHYTHM 2 / MOTION 1.

## Dials
- **ENERGY: 2 (Balanced)**: Authoritative technical clarity without decorative chaos.
- **RHYTHM: 2 (Consistent with deliberate structural breaks)**: Alternating between hero diagnostic overview, interactive workspace, structured reasoning results, OS tools guide, and history log.
- **MOTION: 1 (Calm, functional)**: Fast <=200ms hover/focus/tab transitions on compositor properties (`opacity`, `transform`), strictly respecting `prefers-reduced-motion`. No decorative bounce or floating animations.

## Color Palette (60-30-10)
- **60% Dominant Canvas (Dark Navy)**: `#0A1120`
- **30% Structural Surfaces (Slate & Hairline Borders)**:
  - Primary Surface: `#111C33`
  - Elevated Surface: `#182642`
  - Hairline Border: `#263859`
  - Primary Text: `#F1F5F9`
  - Secondary Text: `#94A3B8`
- **10% Identity & Interactive Accent (Teal & Cyan)**:
  - Identity Teal: `#0D9488` / `#14B8A6`
  - Interactive Cyan Accent: `#22D3EE` (button fill `#06B6D4` with `#04121E` dark label for high WCAG AAA contrast)
- **Semantic Status Colors (Always paired with explicit text labels)**:
  - Full Match / Nominal: `#34D399` + "Terpenuhi Penuh"
  - Partial Match / Warning: `#FBBF24` + "Terpenuhi Sebagian"
  - Error / Unmatched: `#FB7185` + "Perlu Pemeriksaan Lanjut"

## Typography (2+1 Rule)
- **Display / Headings**: `Plus Jakarta Sans` (600, 700), clean geometric clarity with `text-wrap: balance`.
- **Body Prose**: `Public Sans` (400, 500, 600), high readability for step-by-step troubleshooting guidance in Indonesian.
- **Technical Codes / Numerals**: `JetBrains Mono` with `tabular-nums` for aligned Rule IDs (`R01`), Symptom IDs (`G01`), match percentages (`100.0%`), and timestamps.

## Purpose-Gate Decisions (R-31)
- **Dark Navy Canvas**: Chosen intentionally to evoke a diagnostic hardware/OS utility workstation and reduce glare during troubleshooting.
- **Teal & Cyan Accents**: Used solely on primary CTAs, active navigation indicators, selected symptom checkboxes, and focus rings so the user immediately sees interactive controls.
- **Hairline Borders over Heavy Shadows**: Maintains crisp 1-level surface elevation and fast rendering on entry-level laptops (AMD Ryzen 3).
- **Zero-Pill Metadata**: Rule IDs, symptom counts, and timestamps use unboxed tabular monospace text with middle-dot (`·`) separators instead of decorative capsule badges.
- **Interactive Schematic in Hero**: Replaces generic stock graphics with a transparent visualization of how Forward Chaining matches facts (`IF`) to conclusions (`THEN`).
