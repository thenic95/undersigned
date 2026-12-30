// Changed from DRepTalk c22f0c1: only the CIP-108 types and the static contexts are
// left. The canonicalization with JSON-LD, which ran on its server, is removed.
import type { Cip108ReferenceLink } from './infoActionLimits.js';
// A GovTool-style reference link. `referenceHash` (an optional
// {hashAlgorithm, hashDigest} proving the linked document's content) is part
// of the CIP-108 spec but we do not collect it, so it is omitted here.
export interface Cip108Reference extends Cip108ReferenceLink {
  '@type': 'Other';
}

/**
 * The CIP-179 survey link a Conway Info Action carries to point at a survey.
 * Lives at `body.cip179`, so it is inside what the author witness signs.
 */
export interface Cip179SurveyLink {
  specVersion: number;
  kind: 'survey-link';
  surveyTxId: string;
  surveyIndex: number;
}

export interface Cip108Body {
  title: string;
  abstract: string;
  motivation: string;
  rationale: string;
  references?: Cip108Reference[];
  cip179?: Cip179SurveyLink;
}

// Verbatim @context from the official CIP-108 example. A test in DRepTalk
// compares it byte for byte. Do not edit it by hand.
export const CIP108_CONTEXT = {
  '@language': 'en-us',
  CIP100: 'https://github.com/cardano-foundation/CIPs/blob/master/CIP-0100/README.md#',
  CIP108: 'https://github.com/cardano-foundation/CIPs/blob/master/CIP-0108/README.md#',
  hashAlgorithm: 'CIP100:hashAlgorithm',
  body: {
    '@id': 'CIP108:body',
    '@context': {
      references: {
        '@id': 'CIP108:references',
        '@container': '@set',
        '@context': {
          GovernanceMetadata: 'CIP100:GovernanceMetadataReference',
          Other: 'CIP100:OtherReference',
          label: 'CIP100:reference-label',
          uri: 'CIP100:reference-uri',
          referenceHash: {
            '@id': 'CIP108:referenceHash',
            '@context': {
              hashDigest: 'CIP108:hashDigest',
              hashAlgorithm: 'CIP100:hashAlgorithm',
            },
          },
        },
      },
      title: 'CIP108:title',
      abstract: 'CIP108:abstract',
      motivation: 'CIP108:motivation',
      rationale: 'CIP108:rationale',
    },
  },
  authors: {
    '@id': 'CIP100:authors',
    '@container': '@set',
    '@context': {
      name: 'http://xmlns.com/foaf/0.1/name',
      witness: {
        '@id': 'CIP100:witness',
        '@context': {
          witnessAlgorithm: 'CIP100:witnessAlgorithm',
          publicKey: 'CIP100:publicKey',
          signature: 'CIP100:signature',
        },
      },
    },
  },
} as const;

// CIP-179 linkage Change 3: a `body.cip179` link MUST be mapped by the
// document's own @context. The CIP-108 context sets no @vocab, so an unmapped
// field is not merely cosmetic, it is dropped from the canonical form (jsonld
// safe mode raises it outright) and would sit outside the author witness, which
// the spec forbids. `anchorContextMapsCip179Terms` from the cip-179 package
// checks the shape but neither the `@id` nor whether the IRIs are usable, so it
// is necessary and not sufficient: a test in DRepTalk proves each of the four
// sub-fields actually moves the canonical hash.
const CIP179_NS = 'https://github.com/cardano-foundation/CIPs/blob/master/CIP-0179/README.md#';

export const CIP108_CONTEXT_WITH_CIP179 = {
  ...CIP108_CONTEXT,
  CIP179: CIP179_NS,
  body: {
    ...CIP108_CONTEXT.body,
    '@context': {
      ...CIP108_CONTEXT.body['@context'],
      cip179: {
        '@id': 'CIP179:link',
        '@context': {
          specVersion: 'CIP179:specVersion',
          kind: 'CIP179:kind',
          surveyTxId: 'CIP179:surveyTxId',
          surveyIndex: 'CIP179:surveyIndex',
        },
      },
    },
  },
} as const;

/**
 * The context a body must be canonicalized and served with. One predicate, so
 * the witness, the canonical hash and the pinned bytes can never disagree about
 * which context a document uses.
 */
export function contextForBody(body: Cip108Body): typeof CIP108_CONTEXT | typeof CIP108_CONTEXT_WITH_CIP179 {
  return body.cip179 ? CIP108_CONTEXT_WITH_CIP179 : CIP108_CONTEXT;
}

