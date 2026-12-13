export async function onRequest(context) {
    const url = new URL(context.request.url);
    if (url.pathname === '/' && url.searchParams.has('uri')) {
        const target = new URL('/app/', url.origin);
        target.search = url.search;
        return Response.redirect(target.toString(), 302);
    }
    return context.next();
}
