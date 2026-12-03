import React, { useState } from 'react';
import { Check, ChevronsUpDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { cn } from '@/lib/utils';

const storeLabel = (store) => `${store.store_name}${store.location ? `, ${store.location}` : ''}`;

// Every word typed has to appear in the store's name or location, in any
// order: "north sm" finds "SM North EDSA". Items are keyed by store id, so
// match on the label (passed as keywords) rather than cmdk's fuzzy match on
// the id.
function matchStore(value, search, keywords) {
  const label = (keywords || []).join(' ').toLowerCase();
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  return words.every(word => label.includes(word)) ? 1 : 0;
}

// A store picker you can type into, for brands with long store lists.
export default function StoreCombobox({ stores, value, onChange, disabled = false, placeholder = 'Select store...' }) {
  const [open, setOpen] = useState(false);
  const selected = stores.find(store => store.id === value);

  return (
    <Popover open={open && !disabled} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open && !disabled}
          disabled={disabled}
          className={cn('h-9 w-56 justify-between px-3 font-normal', !selected && 'text-muted-foreground')}
        >
          <span className="truncate">{selected ? storeLabel(selected) : placeholder}</span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-72 max-w-[calc(100vw-2rem)] p-0" align="start">
        <Command filter={matchStore}>
          <CommandInput placeholder="Search store..." className="h-9" />
          <CommandList>
            <CommandEmpty>No store found.</CommandEmpty>
            <CommandGroup>
              {stores.map(store => (
                <CommandItem
                  key={store.id}
                  value={store.id}
                  keywords={[storeLabel(store)]}
                  onSelect={() => {
                    onChange(store.id);
                    setOpen(false);
                  }}
                >
                  <Check className={cn('h-4 w-4', store.id === value ? 'opacity-100' : 'opacity-0')} />
                  {storeLabel(store)}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
