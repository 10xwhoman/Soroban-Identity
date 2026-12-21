import { ApolloServer } from "@apollo/server";
import { parse, getOperationAST } from "graphql";
import { GRAPHQL_SCHEMA_SDL, createRoots } from "./graphql.js";

export function needsWrite(query, name) {
  try {
    return getOperationAST(parse(query), name)?.operation === "mutation";
  } catch {
    return false;
  } // Apollo rejects malformed documents before execution.
}

const resolvers = {
  Identity: {
    attestations: ({ id }, _, { loaders }) =>
      loaders.attestationLoader.load(id),
  },
};
for (const [type, fields] of Object.entries(createRoots({}))) {
  resolvers[type] = Object.fromEntries(
    Object.keys(fields).map((field) => [
      field,
      (_, args, context, info) =>
        context.roots[type][field](args, context, info),
    ]),
  );
}
const server = new ApolloServer({
  typeDefs: GRAPHQL_SCHEMA_SDL,
  resolvers,
  includeStacktraceInErrorResponses: false,
});
export async function executeApollo({ context, ...request }) {
  const { body } = await server.executeOperation(request, {
    contextValue: { loaders: context.loaders, roots: createRoots(context) },
  });
  return body.singleResult;
}
