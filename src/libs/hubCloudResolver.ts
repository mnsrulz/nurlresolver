import { BaseUrlResolver, ResolvedMediaItem } from "../BaseResolver.js";

export class HubCloudResolver extends BaseUrlResolver {

    constructor() {
        super({
            domains: [/https?:\/\/(hubcloud)/],
            speedRank: 90
        });
    }

    async resolveInner(_urlToResolve: string): Promise<ResolvedMediaItem[]> {
        console.log(`Resolving hubCloud URL: ${_urlToResolve}`);
        let finalUrl = _urlToResolve;
        let response = await this.gotInstance(_urlToResolve);
        const redirectUrl = this.parseElementAttributes(response.body, 'META[HTTP-EQUIV=refresh]', 'content').at(0)?.split('=').at(1);

        if (redirectUrl) {
            finalUrl = redirectUrl;
            response = await this.gotInstance(redirectUrl);
        }
        const firstLink = this.scrapeLinkHref(response.body, '.vd a');

        if (!firstLink) return [];
        
        const response2 = await this.gotInstance(firstLink);
        const excludeRegex = /\/(box\/admin|tg\/go)|t\.me\/hubcloudreport|one\.one\.one\.one/;
        const allLinks = this.scrapeAllLinks(response2.body, 'body')
            .filter(x => !excludeRegex.test(x.link))
            .filter(x => {
                // drop bare hubcloud.* landing links (e.g. https://hubcloud.xxx/) with no path
                try {
                    const u = new URL(x.link);
                    return !(u.hostname.startsWith('hubcloud.') && (u.pathname === '/' || u.pathname === ''));
                } catch { return true; }
            });
        return allLinks;
    }
}
