import { projectQuery } from '../projectPanels/ui';

const FIELDS = [
  'complianceTags', 'riskLevel', 'dataClassification', 'vulnerabilityStatus', 'lastSecurityReview', 'securityNotes',
  'securityPoliciesUrl', 'encryptionAtRest', 'encryptionInTransit', 'dependenciesWithKnownVulnerabilities',
  'vulnerabilityReportUrl',
];

const graphql: Reactory.Forms.IFormGraphDefinition = {
  query: projectQuery(
    `security {
        securityContact { id firstName lastName email avatar }
        ${FIELDS.join('\n        ')}
      }`,
    Object.fromEntries(['securityContact', ...FIELDS].map((name) => [`security.${name}`, name])),
  ),
};

export default graphql;
