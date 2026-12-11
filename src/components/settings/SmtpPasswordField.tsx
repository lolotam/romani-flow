import { useState } from 'react';
import { CheckCircle2, Eye, EyeOff } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useLanguage } from '@/contexts/LanguageContext';

interface SmtpPasswordFieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  stored: boolean;
  describedBy?: string;
}

export function SmtpPasswordField({ id, label, value, onChange, stored, describedBy }: SmtpPasswordFieldProps) {
  const { t } = useLanguage();
  const [visible, setVisible] = useState(false);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <Label htmlFor={id}>{label}</Label>
        <span role="status" className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
          {stored && <>
            <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0" />
            {t('settings.email.smtpPasswordSaved')}
          </>}
        </span>
      </div>
      <div className="relative" dir="ltr">
        <Input
          id={id}
          type={visible ? 'text' : 'password'}
          autoComplete="new-password"
          aria-describedby={describedBy}
          placeholder={stored ? '••••••••••••••••' : undefined}
          value={value}
          onChange={event => onChange(event.target.value)}
          className="h-11 pr-12 [&::-ms-reveal]:hidden"
        />
        <button
          type="button"
          aria-label={t('settings.memberSmtp.togglePassword')}
          aria-pressed={visible}
          onClick={() => setVisible(shown => !shown)}
          className="absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-e-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {visible ? <EyeOff aria-hidden="true" className="h-4 w-4" /> : <Eye aria-hidden="true" className="h-4 w-4" />}
        </button>
      </div>
    </>
  );
}
