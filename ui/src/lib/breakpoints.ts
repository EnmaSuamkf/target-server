/**
 * The dashboard's one breakpoint set, mirrored from the table at the top of
 * styles/global.css (and its --bp-* custom properties). Media queries cannot
 * read CSS custom properties, so the pixel values live in both places — change
 * them together, and never add a width that is not in this list.
 */
export const BREAKPOINTS = {
	/** Small phones: paired actions stack, tightest padding. */
	compact: 420,
	/** Phones — THE mobile threshold. Mobile-first rules apply at or below it. */
	phone: 640,
	/** Tablets and narrow laptop windows: multi-column grids lose columns. */
	tablet: 900,
} as const;

/** True at or below the phone breakpoint (the mobile layout). */
export const PHONE_QUERY = `(max-width: ${BREAKPOINTS.phone}px)`;
