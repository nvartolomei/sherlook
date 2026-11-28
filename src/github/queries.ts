/// The GraphQL documents. Each is a constant, or a function of the number of
/// lookups and of nothing else: every owner, name, number, cursor, path and
/// id travels as a variable, so no outside text can change a query.

function numbered(count: number, each: (index: number) => string, separator: string): string {
  return Array.from({ length: count }, (_, index) => each(index)).join(separator)
}

function overRepository(variables: string, fields: string): string {
  return `query($owner:String!,$name:String!,${variables}){repository(owner:$owner,name:$name){${fields}}}`
}

/// The pull request and one page of its timeline, oldest first.
export const PULL_REQUEST = overRepository(
  '$number:Int!,$cursor:String',
  `pullRequest(number:$number){
    title author{login} state createdAt closedAt mergedAt
    baseRefName baseRefOid headRefName headRefOid
    headRepository{name owner{login}}
    commits{totalCount}
    timelineItems(first:100,after:$cursor,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT,BASE_REF_FORCE_PUSHED_EVENT,BASE_REF_CHANGED_EVENT,AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT,CLOSED_EVENT,REOPENED_EVENT]){
      pageInfo{hasNextPage endCursor}
      nodes{
        __typename
        ... on HeadRefForcePushedEvent{createdAt actor{login} beforeCommit{oid} afterCommit{oid}}
        ... on BaseRefForcePushedEvent{createdAt actor{login} beforeCommit{oid} afterCommit{oid}}
        ... on BaseRefChangedEvent{createdAt actor{login} previousRefName currentRefName}
        ... on AutomaticBaseChangeSucceededEvent{createdAt actor{login} oldBase newBase}
        ... on ClosedEvent{createdAt actor{login}}
        ... on ReopenedEvent{createdAt actor{login}}
      }
    }
  }`,
)

/// `count` directory listings. Lookup i is alias `t<i>` with the
/// expression "<sha>:<dir>" in variable `e<i>`.
export function treesQuery(count: number): string {
  return overRepository(
    numbered(count, (i) => `$e${i}:String!`, ','),
    numbered(count, (i) => `t${i}:object(expression:$e${i}){__typename ... on Tree{oid entries{name type mode oid}}}`, ' '),
  )
}

/// `count` blobs. Blob i is alias `b<i>` with its id in variable `o<i>`.
export function blobsQuery(count: number): string {
  return overRepository(
    numbered(count, (i) => `$o${i}:GitObjectID!`, ','),
    numbered(count, (i) => `b${i}:object(oid:$o${i}){... on Blob{oid byteSize isBinary isTruncated text}}`, ' '),
  )
}

/// Variables `<prefix>0` .. `<prefix>n-1` for the values of one numbered query.
export function numberedVariables(
  repo: { readonly owner: string; readonly name: string },
  prefix: string,
  values: readonly string[],
): Record<string, string> {
  const variables: Record<string, string> = { owner: repo.owner, name: repo.name }
  values.forEach((value, index) => {
    variables[`${prefix}${index}`] = value
  })
  return variables
}
