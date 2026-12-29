import React, { useId } from 'react';

interface BrandLogoProps {
  size?: number;
  radius?: number;
  className?: string;
}

const OUTER_SQUIRCLE =
  'M 152.0 14.0 L 360.0 14.0 C 484.0 14.0, 498.0 28.0, 498.0 152.0 L 498.0 360.0 C 498.0 484.0, 484.0 498.0, 360.0 498.0 L 152.0 498.0 C 28.0 498.0, 14.0 484.0, 14.0 360.0 L 14.0 152.0 C 14.0 28.0, 28.0 14.0, 152.0 14.0 Z';
const INNER_SQUIRCLE =
  'M 152.5 16.5 L 359.5 16.5 C 481.5 16.5, 495.5 30.5, 495.5 152.5 L 495.5 359.5 C 495.5 481.5, 481.5 495.5, 359.5 495.5 L 152.5 495.5 C 30.5 495.5, 16.5 481.5, 16.5 359.5 L 16.5 152.5 C 16.5 30.5, 30.5 16.5, 152.5 16.5 Z';
const WELL_SQUIRCLE =
  'M 158.0 44.0 L 354.0 44.0 C 456.0 44.0, 468.0 56.0, 468.0 158.0 L 468.0 354.0 C 468.0 456.0, 456.0 468.0, 354.0 468.0 L 158.0 468.0 C 56.0 468.0, 44.0 456.0, 44.0 354.0 L 44.0 158.0 C 44.0 56.0, 56.0 44.0, 158.0 44.0 Z';

const SUNBURST_RAYS = [
  'M 345.19 201.16 L 408.83 190.83 A 9.20 9.20 0 0 0 405.32 172.77 L 342.44 187.02 Z',
  'M 340.02 206.75 L 381.60 226.80 A 7.80 7.80 0 0 0 388.19 212.67 L 346.11 193.70 Z',
  'M 332.55 208.24 L 359.66 261.26 A 9.20 9.20 0 0 0 375.75 252.34 L 345.15 201.26 Z',
  'M 325.63 205.05 L 319.21 252.42 A 7.80 7.80 0 0 0 334.70 254.32 L 339.93 206.80 Z',
  'M 321.91 198.40 L 275.39 245.37 A 9.20 9.20 0 0 0 288.84 257.92 L 332.45 208.22 Z',
  'M 322.81 190.84 L 278.19 198.90 A 7.80 7.80 0 0 0 281.17 214.22 L 325.56 204.98 Z',
  'M 327.98 185.25 L 273.40 157.59 A 9.20 9.20 0 0 0 265.62 174.26 L 321.89 198.30 Z',
  'M 335.45 183.76 L 312.80 141.67 A 7.80 7.80 0 0 0 299.16 149.23 L 322.85 190.74 Z',
  'M 342.37 186.95 L 352.00 124.86 A 9.20 9.20 0 0 0 333.74 122.62 L 328.07 185.20 Z',
  'M 346.09 193.60 L 379.68 158.45 A 7.80 7.80 0 0 0 368.27 147.81 L 335.55 183.78 Z',
];

export const BrandLogo: React.FC<BrandLogoProps> = React.memo(({ size = 24, radius, className }) => {
  const rawId = useId().replace(/:/g, '');
  const id = (name: string) => `${name}-${rawId}`;
  const showDetailFrame = size >= 36;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      width={size}
      height={size}
      className={className}
      style={radius ? { borderRadius: radius } : undefined}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={id('bgBase')} x1="0" y1="0" x2="512" y2="512" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#2C2621" />
          <stop offset="46%" stopColor="#1A1715" />
          <stop offset="100%" stopColor="#110F0D" />
        </linearGradient>

        <linearGradient id={id('topSheen')} x1="256" y1="14" x2="256" y2="215" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFF5EC" stopOpacity="0.09" />
          <stop offset="100%" stopColor="#FFF5EC" stopOpacity="0" />
        </linearGradient>

        <radialGradient id={id('ambientGlow')} cx="336" cy="200" r="265" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F0855D" stopOpacity="0.36" />
          <stop offset="46%" stopColor="#C85F3B" stopOpacity="0.14" />
          <stop offset="100%" stopColor="#12100E" stopOpacity="0" />
        </radialGradient>

        <radialGradient id={id('bottomBounce')} cx="122" cy="422" r="240" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E08A6D" stopOpacity="0.12" />
          <stop offset="100%" stopColor="#12100E" stopOpacity="0" />
        </radialGradient>

        <linearGradient id={id('rimGrad')} x1="20" y1="18" x2="492" y2="494" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFF4E8" stopOpacity="0.42" />
          <stop offset="32%" stopColor="#E58E6E" stopOpacity="0.25" />
          <stop offset="68%" stopColor="#7B432F" stopOpacity="0.26" />
          <stop offset="100%" stopColor="#EE9372" stopOpacity="0.56" />
        </linearGradient>

        <linearGradient id={id('wellStroke')} x1="44" y1="44" x2="468" y2="468" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFF7F0" stopOpacity="0.08" />
          <stop offset="50%" stopColor="#FFFFFF" stopOpacity="0.025" />
          <stop offset="100%" stopColor="#E58A6A" stopOpacity="0.15" />
        </linearGradient>

        <linearGradient id={id('chevronGrad')} x1="115" y1="158" x2="245" y2="352" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="55%" stopColor="#FAF5EF" />
          <stop offset="100%" stopColor="#E5DBD0" />
        </linearGradient>

        <radialGradient id={id('sparkGrad')} cx="322" cy="184" r="94" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFF4E8" />
          <stop offset="28%" stopColor="#FAB28E" />
          <stop offset="65%" stopColor="#E67950" />
          <stop offset="100%" stopColor="#C65633" />
        </radialGradient>

        <linearGradient id={id('cursorGrad')} x1="270" y1="340" x2="398" y2="340" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FCB997" />
          <stop offset="52%" stopColor="#E67D57" />
          <stop offset="100%" stopColor="#C95B37" />
        </linearGradient>

        <filter id={id('emblemShadow')} filterUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">
          <feDropShadow dx="0" dy="10" stdDeviation="11" floodColor="#060504" floodOpacity="0.52" />
        </filter>

        <filter id={id('sparkShadow')} filterUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">
          <feDropShadow dx="0" dy="5" stdDeviation="14" floodColor="#EA7950" floodOpacity="0.46" />
          <feDropShadow dx="0" dy="8" stdDeviation="7" floodColor="#080605" floodOpacity="0.38" />
        </filter>
      </defs>

      <path d={OUTER_SQUIRCLE} fill={`url(#${id('bgBase')})`} />
      <path d={OUTER_SQUIRCLE} fill={`url(#${id('ambientGlow')})`} />
      <path d={OUTER_SQUIRCLE} fill={`url(#${id('bottomBounce')})`} />
      <path d={OUTER_SQUIRCLE} fill={`url(#${id('topSheen')})`} />

      {showDetailFrame && (
        <>
          <path d={WELL_SQUIRCLE} fill="none" stroke={`url(#${id('wellStroke')})`} strokeWidth="2" />
          <circle cx="110" cy="94" r="6.5" fill="#E8845E" opacity="0.65" />
          <circle cx="132" cy="94" r="6.5" fill="#F2EDE4" opacity="0.25" />
          <circle cx="154" cy="94" r="6.5" fill="#F2EDE4" opacity="0.14" />
        </>
      )}

      <path d={INNER_SQUIRCLE} fill="none" stroke={`url(#${id('rimGrad')})`} strokeWidth="5" />

      <g filter={`url(#${id('emblemShadow')})`}>
        <path
          d="M 126 176 L 220 258 L 126 340"
          fill="none"
          stroke={`url(#${id('chevronGrad')})`}
          strokeWidth="46"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>

      <g filter={`url(#${id('sparkShadow')})`}>
        {SUNBURST_RAYS.map((d, idx) => (
          <path key={idx} d={d} fill={`url(#${id('sparkGrad')})`} />
        ))}
        <circle cx="334" cy="196" r="24" fill={`url(#${id('sparkGrad')})`} />
      </g>

      <g filter={`url(#${id('emblemShadow')})`}>
        <rect x="270" y="322" width="124" height="38" rx="19" fill={`url(#${id('cursorGrad')})`} />
      </g>
    </svg>
  );
});

BrandLogo.displayName = 'BrandLogo';
