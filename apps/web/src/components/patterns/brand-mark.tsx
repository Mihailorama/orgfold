import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { useCompanyBrand } from '@/lib/brand';
import { cn } from '@/lib/utils';

/** The mark for this installation, with the first letter as a fallback. */
export function BrandMark({
  className,
  children,
  fallbackName = '',
}: {
  className?: string;
  children?: React.ReactNode;
  fallbackName?: string;
}) {
  const brand = useCompanyBrand();
  const name = brand.name ?? fallbackName;
  return (
    <div className={cn('flex min-w-0 items-center gap-2 font-semibold', className)}>
      <Avatar aria-hidden="true" className="rounded-md">
        {brand.logoUrl && (
          <AvatarImage
            alt=""
            className="object-contain"
            crossOrigin="anonymous"
            referrerPolicy="no-referrer"
            src={brand.logoUrl}
          />
        )}
        <AvatarFallback className="rounded-md bg-primary text-primary-foreground [font-size:inherit]">
          {name.charAt(0).toUpperCase()}
        </AvatarFallback>
      </Avatar>
      <span className="min-w-0">
        <span className="block truncate">{name}</span>
        {children}
      </span>
    </div>
  );
}
