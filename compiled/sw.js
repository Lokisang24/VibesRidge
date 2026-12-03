/**
 * Copyright 2018 Google Inc. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *     http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// If the loader is already loaded, just stop.
if (!self.define) {
  let registry = {};

  // Used for `eval` and `importScripts` where we can't get script URL by other means.
  // In both cases, it's safe to use a global var because those functions are synchronous.
  let nextDefineUri;

  const singleRequire = (uri, parentUri) => {
    uri = new URL(uri + ".js", parentUri).href;
    return registry[uri] || (
      
        new Promise(resolve => {
          if ("document" in self) {
            const script = document.createElement("script");
            script.src = uri;
            script.onload = resolve;
            document.head.appendChild(script);
          } else {
            nextDefineUri = uri;
            importScripts(uri);
            resolve();
          }
        })
      
      .then(() => {
        let promise = registry[uri];
        if (!promise) {
          throw new Error(`Module ${uri} didn’t register its module`);
        }
        return promise;
      })
    );
  };

  self.define = (depsNames, factory) => {
    const uri = nextDefineUri || ("document" in self ? document.currentScript.src : "") || location.href;
    if (registry[uri]) {
      // Module is already loading or loaded.
      return;
    }
    let exports = {};
    const require = depUri => singleRequire(depUri, uri);
    const specialDeps = {
      module: { uri },
      exports,
      require
    };
    registry[uri] = Promise.all(depsNames.map(
      depName => specialDeps[depName] || require(depName)
    )).then(deps => {
      factory(...deps);
      return exports;
    });
  };
}
define(['./workbox-afac4cd2'], (function (workbox) { 'use strict';

  self.skipWaiting();
  workbox.clientsClaim();
  /**
   * The precacheAndRoute() method efficiently caches and responds to
   * requests for URLs in the manifest.
   * See https://goo.gl/S9QRab
   */
  workbox.precacheAndRoute([{
    "url": "pwa-maskable-512x512.png",
    "revision": "5a4fc4467c47678e98ce5b7e09de1a61"
  }, {
    "url": "pwa-512x512.png",
    "revision": "3eb15b8dab6c1a01b456558dd26e03fa"
  }, {
    "url": "pwa-192x192.png",
    "revision": "94c3071ebb6466c4b30544904c000c20"
  }, {
    "url": "index.html",
    "revision": "5732c706328c00c3b74d061088a55d08"
  }, {
    "url": "icon.svg",
    "revision": "fd6e822daf458f5e46f7562f272c4b37"
  }, {
    "url": "apple-touch-icon.png",
    "revision": "433f056e383ba82f1b592b7e477c2f35"
  }, {
    "url": "src/assets/images/poster_thaba_bosiu_culture_1795951232610.jpg",
    "revision": "ac8c52bcd9ad43bb6480bcfc3d6d33b0"
  }, {
    "url": "src/assets/images/poster_semonkong_highland_1795951234210.jpg",
    "revision": "831d283c3bad7fb1dbdf1f17093e6576"
  }, {
    "url": "src/assets/images/poster_roma_acoustic_1795951233956.jpg",
    "revision": "f9b9afa8774394dda7141228c7e624c3"
  }, {
    "url": "src/assets/images/poster_maseru_night_run_1795951232432.jpg",
    "revision": "00aaec09e2666a46f567c967ae3ac362"
  }, {
    "url": "src/assets/images/poster_maluti_festival_1795951231164.jpg",
    "revision": "a9a5e5dc448b8a8a33ab8b0ee96b56f7"
  }, {
    "url": "src/assets/images/poster_lesotho_tech_summit_1795951233442.jpg",
    "revision": "29f3de6778a5638f629ce3e09ceca6d7"
  }, {
    "url": "assets/index-YTUBL9X-.css",
    "revision": null
  }, {
    "url": "assets/index-DVRDRJtL.js",
    "revision": null
  }, {
    "url": "assets/aistudio/screenshot_1_32f18301.png",
    "revision": null
  }, {
    "url": "assets/aistudio/Screenshot__45__6578378d.png",
    "revision": null
  }, {
    "url": "assets/aistudio/Screenshot__41__94568f0f.png",
    "revision": null
  }, {
    "url": "apple-touch-icon.png",
    "revision": "433f056e383ba82f1b592b7e477c2f35"
  }, {
    "url": "icon.svg",
    "revision": "fd6e822daf458f5e46f7562f272c4b37"
  }, {
    "url": "pwa-192x192.png",
    "revision": "94c3071ebb6466c4b30544904c000c20"
  }, {
    "url": "pwa-512x512.png",
    "revision": "3eb15b8dab6c1a01b456558dd26e03fa"
  }, {
    "url": "pwa-maskable-512x512.png",
    "revision": "5a4fc4467c47678e98ce5b7e09de1a61"
  }, {
    "url": "manifest.webmanifest",
    "revision": "06f8d4d9ec3e746fe556cbf798e20e37"
  }], {});
  workbox.cleanupOutdatedCaches();
  workbox.registerRoute(new workbox.NavigationRoute(workbox.createHandlerBoundToURL("index.html"), {
    denylist: [/^\/api\//]
  }));
  workbox.registerRoute(/^https:\/\/fonts\.googleapis\.com\/.*/i, new workbox.CacheFirst({
    "cacheName": "google-fonts-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 10,
      maxAgeSeconds: 31536000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');
  workbox.registerRoute(/^https:\/\/fonts\.gstatic\.com\/.*/i, new workbox.CacheFirst({
    "cacheName": "gstatic-fonts-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 10,
      maxAgeSeconds: 31536000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');

}));
