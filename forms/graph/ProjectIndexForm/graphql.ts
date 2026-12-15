const graphql: Reactory.Forms.IFormGraphDefinition = {
  mutation: {
    edit: {
      name: 'ReactorSyncCatalogNodes',
      text: `
      mutation ReactorSyncCatalogNodes($ids: [Int!]) {
        ReactorSyncCatalogNodes(request: { ids: $ids }) {
          ... on ReactorCatalogJobAccepted {
            jobId
            message
          }
          ... on CatalogNodeSyncSuccess {
            message
          }
          ... on CatalogNodeSyncFailure {
            errors
          }
        }
      }
      `,
      variables: {
        'formData.id': 'ids[0]',
      },
      resultType: 'object',
      onSuccessMethod: 'notification',
      notification: {
        title: 'Catalog indexing started',
        type: 'success',
      },
    }
  },  
}

export default graphql;