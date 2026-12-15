import Reactory from '@reactorynet/reactory-core';

const graphql: Reactory.Forms.IFormGraphDefinition = {
  queries: {
    projectHistory: {
      name: 'ReactorProjectByName',
      text: `query ReactorProject($name: String!, $paging: PagingRequest, $filter: ReactorProjectHistoryFilter) {
        ReactorProjectByName(name: $name) {
          id
          name
          nameSpace
          version
          history(paging: $paging, filter: $filter) {
            paging {
              page
              pageSize
              hasNext
              total
            }
            history {
              id
              type
              title
              description
              status
              source
              createdBy {
                id
                firstName
                lastName
              }
              created
              updated
            }
          }
        }
      }`,
      resultType: 'object',
      // The table widget maps the variables and the result (uiSchema.ts) and
      // sends `paging` itself.
    },
  },
};

export default graphql;
