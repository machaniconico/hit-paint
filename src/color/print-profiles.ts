import type { CmykPrintProfileId } from '../types';

export interface CmykPrintProfile {
  readonly id: CmykPrintProfileId;
  readonly label: string;
  readonly gcr: number;
  readonly maxTac: number;
}

export const CMYK_PRINT_PROFILES: Readonly<Record<CmykPrintProfileId, CmykPrintProfile>> = {
  JapanColor2001Coated: {
    id: 'JapanColor2001Coated',
    label: 'Japan Color 2001 Coated',
    gcr: 0.75,
    maxTac: 3.0,
  },
  JapanColor2002Newspaper: {
    id: 'JapanColor2002Newspaper',
    label: 'Japan Color 2002 Newspaper',
    gcr: 0.85,
    maxTac: 2.6,
  },
  SWOPv2: {
    id: 'SWOPv2',
    label: 'SWOP v2',
    gcr: 0.75,
    maxTac: 3.0,
  },
  FOGRA39: {
    id: 'FOGRA39',
    label: 'FOGRA39',
    gcr: 0.75,
    maxTac: 3.2,
  },
};
