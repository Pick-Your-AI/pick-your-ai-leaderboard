import markSvg from "../brand/mark.svg?raw";

/**
 * The Pick Your AI mark: the brand kit's logo/mark.svg, unmodified (kit decision 0002).
 * Inlined because the Content-Security-Policy allows no images from this site (img-src).
 * brand-check verifies apps/web/src/brand/mark.svg against the kit's checksum.
 */
export function BrandMark() {
  return <span aria-hidden="true" className="wordmark-mark" dangerouslySetInnerHTML={{ __html: markSvg }} />;
}
