=== Dr. Speed: AI Assets Scanner – Debloat & Dequeue Unused CSS/JS ===
Contributors: dalibord
Tags: performance, dequeue, unload unused css, optimize javascript, page speed
Requires at least: 6.2
Tested up to: 7.2
Requires PHP: 8.0
Stable tag: 1.9.16
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Debloat WordPress: unload unused CSS and JavaScript per page, dequeue with verified rules, optimize CSS/JS loading. One-click Code Unloader sync.

== Description ==

Dr. Speed: AI Assets Scanner debloats WordPress by automatically finding unused CSS and JavaScript on individual pages. It scans desktop and mobile pages, VERIFIES asset-unloading candidates, and prepares per-page rules to dequeue unnecessary files.

Unload files where they aren't needed to speed up pages and reduce HTTP requests, page weight, bandwidth, and browser work. Fewer scripts and stylesheets per page means better performance and page speed. Review the results before applying rules.

= Unload unused CSS and JavaScript to optimize page speed =

Most WordPress sites load every plugin's CSS and JavaScript on every page: a contact-form script on the blog, a slider stylesheet on checkout, a page-builder bundle on a plain post. AI Assets Scanner is an AI-assisted asset manager for exactly that problem. It finds the unused CSS and unused JavaScript files on each page, checks that removing them is safe, and gives you per-page dequeue rules. Applied with Code Unloader, those rules unload the files on the pages that do not need them, which is the fastest way to debloat a site and optimize CSS and JavaScript loading without touching your theme, your plugins, or the files themselves.

[youtube https://youtu.be/YC_0s0cGxe0]

Official plugin homepage, features, and scan credits:
[https://wpservice.pro/our-products/ai-assets-scanner/](https://wpservice.pro/our-products/ai-assets-scanner/)

= Recommended companion: Code Unloader =

I recommend using AI Assets Scanner with Code Unloader, my free WordPress plugin for unloading CSS and JavaScript. Both plugins are developed by Dalibor Druzinec at WPservice.pro.

Code Unloader:
[https://wordpress.org/plugins/code-unloader/](https://wordpress.org/plugins/code-unloader/)

AI Assets Scanner generates the rules; Code Unloader applies them. Install Code Unloader on the scanned site for one-click Push/Sync or manual JSON import.

Use Sync to add recommendations while keeping your existing rules. If a new scan finds that a file an earlier scan unloaded should load again on a page, Sync does that too. Push replaces the active setup after taking a snapshot. You can undo the last Push/Sync.

= What the scanner does =

* **Unload unused CSS and JS per page:** the rules dequeue whole files where a page does not need them. Nothing is minified, rewritten, or deleted.
* **Automatic discovery:** choose pages, posts, and custom post types from your sitemap or database.
* **Desktop and mobile scans:** inspect page assets in a real browser and review page-level recommendations.
* **Safe and Aggressive groups:** separate assets not loaded on a page from loaded assets that passed removal checks.
* **Protected assets:** safeguards retain detected payment, form, anti-spam, analytics, and WordPress core assets and report what was kept.
* **Optimizer awareness:** detect supported tools such as WP Rocket, FlyingPress, LiteSpeed Cache, Autoptimize and Perfmatters, and report scan bypass status.
* **History and exports:** review credit usage, re-download JSON rules, and export scan history to ZIP.
* **Access guidance:** configure Cloudflare/firewall access or HTTP Basic Auth for protected staging pages.

= Free plugin, credit-based scanning service =

The plugin is free; browser scans run on the paid WPservice.pro service. An API key and credits are required. New sites can request free starter credits in Settings.

A billable page scan costs one credit. Extra Time (ET) can add one credit when the extended scan runs. Results show credits used and returned. See the official homepage for current packs.

The scanner does not add scripts or styles to ordinary visitor requests. Its frontend scan helpers run only for requests with a valid one-time scan token.

= Help and support =

Support is handled on the WordPress.org forum. For setup or scanning issues, include your plugin version, scan ID, and the displayed error:
[https://wordpress.org/support/plugin/dr-speed-ai-assets-scanner/](https://wordpress.org/support/plugin/dr-speed-ai-assets-scanner/)

If the plugin helps your site, a review helps others find it:
[https://wordpress.org/support/plugin/dr-speed-ai-assets-scanner/reviews/](https://wordpress.org/support/plugin/dr-speed-ai-assets-scanner/reviews/)

== Installation ==

1. Install and activate **Dr. Speed: AI Assets Scanner** from **Plugins > Add New**, or upload its ZIP file.
2. Install and activate **Code Unloader** if you want to apply the generated rules directly.
3. Open **Dr. Speed: AI Assets Scanner > Settings**. Click **Validate your key** to request starter credits or restore an existing free key, or save your purchased API key.
4. Open the scanner, click **Discover Pages**, select the URLs and click **Start Scan**.
5. Review the Safe and Aggressive recommendations. Use **Sync with Code Unloader**, **Push to Code Unloader**, or download the JSON file for manual import.
6. Clear affected page caches and test desktop/mobile layouts, forms, and other interactions. Use **Undo last Push/Sync** if you need to revert the last application.

== Frequently Asked Questions ==

= How do I dequeue unused CSS and JavaScript in WordPress? =

Run a scan, review the Safe and Aggressive recommendations, then apply them: with Code Unloader installed, click **Sync with Code Unloader** or **Push to Code Unloader**; without it, download the JSON rules and import them into your asset manager. The rules dequeue the listed files only on the pages where they are not needed.

= Does AI Assets Scanner unload CSS and JavaScript by itself? =

Scans generate recommendations without applying changes. You can inspect results without Code Unloader; install it on the scanned site to apply rules with Push/Sync or import the exported JSON. Unloading stops files from loading on selected pages; it does not delete them.

= How do I add Code Unloader? =

On the scanner screen, click **Install and activate Code Unloader** (you need permission to install plugins). Or install it from Plugins → Add New: search for Code Unloader.

= What is the difference between Safe and Aggressive rules? =

Safe rules target assets not loaded on the scanned page. Aggressive rules target loaded assets that passed the scanner's removal checks. Automated checks cannot cover every interaction or visitor state, so review the rules and test your pages after applying them.

= Is this the same as remove unused CSS, caching, or minification? =

No. AI Assets Scanner targets whole files on specific pages. It complements caching, minification, and remove-unused-CSS tools that reduce selectors inside stylesheets. It does not disable entire plugins.

= Can I optimize CSS and JavaScript loading without minifying? =

Yes. Unloading whole files on the pages that do not use them removes their requests entirely, which minification and combining cannot do. Both can be used together: unload what a page never needs, then minify what remains.

= Will this speed up my site and improve PageSpeed or Core Web Vitals? =

Unloading unnecessary assets can improve frontend performance. Results depend on your theme, plugins, and other bottlenecks. Compare before-and-after tests; no particular PageSpeed or Core Web Vitals result is guaranteed.

= My site is behind Cloudflare. Will scans be blocked? =

A firewall or rate limit can block scans. Settings provides guidance and a Cloudflare WAF rule using a site-specific scanner header. Review access warnings before relying on an incomplete result.

= What is removed when I delete the plugin? =

The plugin's options, scan history, stored results and scheduled tasks are removed from WordPress. A paid API key stays saved, so a reinstall works straight away. A free key is removed; **Validate your key** brings it back. To remove a paid key too, delete the `drspeed_aias_api_key` option, for example with WP-CLI. Export your history first if you want to keep it.

= I installed AI Assets Scanner from wpservice.pro before it was on WordPress.org. How do I switch? =

The WordPress.org edition lives in a different plugin folder, so WordPress sees it as a new plugin. Switch in this order:

1. If you want to keep your scan history, open **Scan History** and click **Export to ZIP**.
2. **Deactivate** the old AI Assets Scanner. Do not delete it yet.
3. Install and activate **Dr. Speed: AI Assets Scanner** from **Plugins > Add New**. Your API key, credits, and settings carry over.
4. Remove the old plugin's folder, `wp-content/plugins/ai-assets-scanner`, with FTP or your host's file manager. Do not use the **Delete** link: the old version's delete routine erases the scanner secret, worker address, and scan history that the new plugin now uses.

= I deleted and reinstalled the plugin. Where is my key? =

A paid key is still in place. For a free key, open **Settings** and click **Validate your key**: the same key comes back with its remaining credits. Deactivating the plugin does not remove the key.

== External services ==

This plugin connects to two services run by WPservice.pro. Nothing is sent to them until you either save an API key or click **Validate your key** in Settings. Separately, if you click **Install and activate Code Unloader**, WordPress itself downloads that plugin from WordPress.org (see the last entry).

**wpservice.pro API** (`https://wpservice.pro/wp-json/cu-scanner/v1/`) handles accounts and credits.

* When you click **Validate your key**: your site's domain and the plugin version, to create a free API key (first install) or restore this site's existing one.
* When you save or refresh your key: the API key and your site's domain, to check the key and read your credit balance.
* When you start a scan: the number of pages, your domain, and the API key, to reserve credits. Credits are charged or returned when the scan ends.
* During a scan: status events tied to the scan ID, so the scan can be billed and supported. They contain the names of caching or optimization plugins detected on your site, whether each was paused for the scan, and hashed (unreadable) page paths.
* If someone requests your site with an invalid scan token: one security event with a hashed IP address, user agent, and path, sent at most once every 10 minutes.

**Scanning worker** (`https://scanner.wpservice.pro`, with `https://cu-scanner-railway-production.up.railway.app` as its fallback address) renders your pages. The plugin tries the first address and uses the second only when the first cannot be reached at all.

* When you start a scan: the page URLs, your API key, a one-time scan token, the scanner secret the plugin generates for CDN rules, a summary of detected caching or optimization plugins, and the plugin version. If you entered an HTTP Basic Auth login for a staging site in Settings, that login is sent too, so the worker can open protected pages.
* The worker then loads those pages from your site in a headless browser, the same way a visitor would.

**Checks from your server before a scan.** When you start a scan, the plugin itself sends requests from your WordPress server: to detect caching, CDN and firewall setups on other sites you scan, and to check that each site's firewall lets the scanner in. These requests go only to the sites you chose to scan: the pages you selected and, at most, each site's root address. The caching check follows up to three redirects from those pages, which can lead to another address, and sends no credentials. The requests identify themselves with a user agent containing "CU-Scanner", except one comparison request per site with an ordinary browser user agent, sent only when that site has already refused the named ones. For your own site only, the firewall check carries your Scanner Secret header, and your staging login if you set one. Nothing is sent to WPservice.pro by these checks.

The **Buy credits** button opens wpservice.pro with your free key and domain in the address, so the purchase is linked to your site.

Service terms: [https://wpservice.pro/terms-and-conditions/](https://wpservice.pro/terms-and-conditions/)
Privacy policy:[https://wpservice.pro/privacy-policy/](https://wpservice.pro/privacy-policy/) 

**WordPress.org** (`https://api.wordpress.org`, `https://downloads.wordpress.org`) is contacted only when you click **Install and activate Code Unloader**. WordPress's own plugin installer asks WordPress.org for the Code Unloader package and downloads it — the same requests WordPress makes when you install a plugin from Plugins → Add New. WordPress sends the plugin's name, your site's address, your WordPress version and your admin language. This plugin adds no data of its own. WordPress.org privacy policy: https://wordpress.org/about/privacy/

== Screenshots ==

1. The initial page
2. Scanning selected pages
3. After scan screen with the option to push/sync findings with Code Unloader 
4. New findings synced. 38 aggressive and 1 safe rule were unloaded from the scanned pages
5. Settings - Validate your key before scanning (get a free API key)

== Changelog ==

= 1.9.16 =
* Fix: Sync now lets a stylesheet or script load again on a page where a new scan finds that it should no longer be unloaded. Before, the older rule stayed in place. Undo puts it back. Rules you changed in Code Unloader are not touched.
* Fix: In the scan animation, the points on the radar now light up while the green sweep is over them, not after it has passed.

= 1.9.15 =
* Added: Install and activate Code Unloader from the scanner screen in one click, with WordPress's own plugin installer (you need permission to install plugins). On WordPress 6.2–6.4 the last step is a link to the Plugins screen.
* Added: The results screen offers Sync and Push as soon as Code Unloader is active — no rescan needed.
* Added: Screen readers announce the install progress and when Code Unloader is active, and keyboard focus stays with the install control.
* Changed: A calmer "before you scan" panel. Optional steps and tips are no longer counted as warnings, rows that need your confirmation come first, and the badge reads "Ready to scan" unless something needs your confirmation.
* Changed: Perfmatters, Asset CleanUp and NitroPack are bypassed automatically for the scan. You no longer need to switch them off first.
* Changed: The Wordfence and Cloudflare tips no longer ask you to switch protection off before a scan.
* Changed: Wordfence Login Security is no longer listed as a scan concern — it only protects your login page.
* Changed: When some pages could not be scanned, the results screen says when those pages weren't charged.
* Changed: Tested up to WordPress 7.2.
* Fixed: Asset CleanUp, NitroPack, Swift Performance and Scripts To Footer were not detected on your own site.

= 1.9.14 =
* Added: Sync works for scans of any size — it adds rules in batches, shows its progress, can be continued after an interruption, and Undo covers the whole Sync.
* Changed: Push refuses scans with more than 120 rules and points to Sync.

= 1.9.13 =
* Changed: the "Some pages couldn't be fully scanned" notice sits below the page results, under Run Another Scan.
* Changed: status text in the results table takes its row's background colour.
* Fixed: Sync adds only this scan's rules to Code Unloader; it no longer brings back rules from earlier Syncs (including deleted and undone ones), which could add hundreds of rules and make Sync time out.
* Fixed: a Sync that adds nothing no longer clears Undo for the earlier Sync.
* Fixed: when Sync, Push or Undo gets no valid reply, the message says the change may still have gone through and shows the HTTP status, instead of "failed".

= 1.9.12 =
* Added: a page that redirects the scanner to another page or site reads "Not scanned: redirected to …" in the results, and the banner says no rules were made and no credit was used; during the scan its live row reads "Not scanned: redirected".
* Changed: partial rows that still delivered rules and used a credit are light green instead of yellow.
* Changed: long status text in the results table wraps instead of widening the column.

= 1.9.11 =
* Added: before a scan starts, the plugin checks whether the site's firewall blocks the scanner by name; if so the scan does not start and a dialog explains what to allow.
* Added: if your own site refuses the test for reasons not specific to the scanner, a notice points to the firewall and CDN steps in Settings; the scan still runs.
* Changed: the "Checking…" and "Detecting target stack…" status lines stay pinned at the bottom of the screen while they run.

= 1.9.10 =
* Fixed: scans work again on hosts that block the scanner's address. Some hosting providers block the shared network addresses the scanner runs on. The plugin now reaches the scanner through scanner.wpservice.pro first and falls back to the previous address only when the first cannot be reached at all. Nothing to configure.

= 1.9.9 =
* Fixed: during a scan, the "Optimizer bypass" row said "Applied" as soon as the scanner added its bypass parameters, even on sites that remove them. It now says "Requested" until a finished page confirms the bypass, and "Lost — optimizer stayed on" when a finished page lost it. The results page then explains what to allow.
* Fixed: a scan queued locally while the backend is unreachable can now be cancelled. Cancel discards it, releases its credit reservation and stops the automatic retries.
* Changed: in the admin header, "Verified by Dr. Speed Lab" now sits at the top right, with "Powered by WPservice.pro" below it.

= 1.9.8 =
* New: a warning on the results page when a site removes the scanner's URL parameters. A redirect that strips them can leave the page measured with the optimizer still running, and the results used to say the opposite. The results row and one panel now say so, with the exact parameters to allow.
* New: on your own site, the scanner's parameters now pass through Yoast SEO's URL cleanup automatically, on scan requests only. Normal visitors and your Yoast settings are not affected.
* New: a "Verified by Dr. Speed Lab" badge in the admin header.
* New: on a new install with no key, the Settings page dims around "Validate your key", so the first step is obvious. It goes away once a key is in place.
* Changed: deleting the plugin now keeps a paid API key, so a reinstall works straight away. Before, a reinstall lost the key, and Validate could only offer a free one. A free key is still removed, and Validate brings it back.

= 1.9.7 =
* Fixed pages that failed inside the scanner (for example a page that hit the scanner's time limit) being reported as "blocked" by your host with a server error. They now get their own message saying what happened, and nothing on the screen blames your site for them.
* Fixed "The rules from the unblocked device are complete" appearing when both devices were blocked. It now appears only when one device really got through, and says whether its rules are ready to Push/Sync or to download.
* When one device is blocked and the other is fine, the results row is now a yellow "partial" row that leads with the device that worked, and counts as a successful page.
* When the scanner service identifies your hosting company's bot protection (SiteGround), the message now names it and suggests pausing that protection during the scan.
* The message shown after a scan can now be translated.

= 1.9.6 =
* Fixed a scan that failed with "Error: undefined" on sites running an optimizer the plugin cannot bypass automatically (for example SiteGround Optimizer, or an optimizer with minification on): the confirmation dialog now opens as intended, and until you confirm no scan is started and no credit is used. Before this fix the scan still ran in the background and used a credit while the screen showed the error.

= 1.9.5 =
* New Ratings & Reviews and Having issues? boxes at the bottom of the scanner sidebar, linking to the plugin's WordPress.org reviews and support forum.
* The "Found a bug? Get in touch" links to wpservice.pro are gone; support is handled on WordPress.org.
* "Dr. Speed" in the header is no longer bold.

= 1.9.4 =
* Fixed a fatal error on WordPress versions before 7.0 when the scanner loaded a page with its scan token.
* Every setting, option, and hook now uses the plugin's own `drspeed_aias_` prefix. Your API key, settings, and scan history move to the new names automatically on the first page load after updating.
* Fixed PHP warnings on the history page and in the menu badge for incomplete history records.
* New Dr. Speed header on every screen: "Dr. Speed | AI Assets Scanner" with the tagline "Safely debloat your pages with one push of a button."
* Every screen now fits any window width without a sideways scrollbar. On narrow screens, the scan results and the scan history show each URL or scan as a labelled card, and buttons wrap their labels instead of cutting them off.

Earlier release history:
[https://github.com/2slowDD/WP-AI-Assets-Scanner/blob/main/CHANGELOG.md](https://github.com/2slowDD/WP-AI-Assets-Scanner/blob/main/CHANGELOG.md)

== Upgrade Notice ==

= 1.9.5 =
Support and reviews now go through WordPress.org; sidebar links added.

= 1.9.4 =
Fixes a fatal error on WordPress 6.x during scans. Settings move to new names automatically.
