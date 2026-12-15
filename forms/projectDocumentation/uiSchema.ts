import { ago, list } from "../projectPanels/ui";

const uiSchema: Reactory.Schema.IFormUISchema = {
  "ui:field": "GridLayout",
  "ui:form": {
   toolbarStyle: {
    display: 'none',
    height: 0,
   },
   showSubmit: false,
   showRefresh: false,
   componentType: "div",
   style: {
    display: "flex",
    flexDirection: "column",    
   }
  },
  "ui:grid-options": {
   container: 'Paper',
   containerProps: {
    elevation: 0,
    square: true,
    variant: 'outlined',
    sx: {
     padding: 2,
     marginTop: 2,
     marginBottom: 2,
     minHeight: '100%',
     display: 'flex',
     flexDirection: 'column',
    },
   },
  },
  "ui:grid-layout": [
    {
      project: { xs: 12, sm: 12, md: 12, lg: 12, xl: 12 },
      primaryDocumentation: { xs: 12, sm: 12, md: 8, lg: 8, xl: 8 },
      additionalDocumentation: { xs: 12, sm: 12, md: 4, lg: 4, xl: 4 },
    },
  ],
  project: {
    "ui:widget": "StaticContentWidget", 
    "ui:options": {
      showLabel: false,
      defaultContent:
        "Welcome to the Project Documentation Page. Here you can find all the documentation for the project.",
      variant: "h4",
      color: "primary",
      gutterBottom: true,
      slug: "${formContext?.props?.serviceId}-project-documentation",
      slugSourceProps: {
        basePath: "profiles/zepz-engineer/projects/documentation",
      },
    },
  },
  primaryDocumentation: {
    "ui:options": {
     showLabel: false,
    },
    "ui:field": "GridLayout",
    "ui:grid-layout": [
      {
        content: { xs: 12, sm: 12, md: 12, lg: 12, xl: 12 },        
      }
    ],
    "ui:grid-options": {
      container: 'Paper',
      containerProps: {
        elevation: 1,              
        sx: {
          padding: 1,
          marginTop: 0,
          marginBottom: 0,
          minHeight: '100%',
          border: 'none'
        },
      },
    },
    content: {
      "ui:widget": "ContentWidget",
      "ui:options": {
       showLabel: false,
       format: "markdown",
      }
    },
  },
  additionalDocumentation: list({
    primary: "${item.title}",
    secondary: `\${[item.format, item.updated && "updated " + ${ago("item.updated")}].filter(Boolean).join(" · ")}`,
    empty: "No other documents at the top of the repository or in its docs folder",
    icon: "description",
    href: "${item.url || \"\"}",
  }),
};

export default uiSchema; 