import React, { useId } from 'react';
import { Box, TextField, Typography } from '@mui/material';

interface DateRangePickerProps {
  startDate: string;
  endDate: string;
  setStartDate: (date: string) => void;
  setEndDate: (date: string) => void;
  error: string;
}

const DateRangePicker: React.FC<DateRangePickerProps> = ({
  startDate,
  endDate,
  setStartDate,
  setEndDate,
  error,
}) => {
  const hintId = useId();
  return (
    <Box
      sx={{
        display: 'grid',
        gap: 1,
        gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' },
      }}
    >
      <TextField
        label="Start Date"
        type="date"
        value={startDate}
        onChange={(e) => setStartDate(e.target.value)}
        size="small"
        slotProps={{ inputLabel: { shrink: true }, htmlInput: { 'aria-describedby': hintId } }}
        error={Boolean(error)}
      />
      <TextField
        label="End Date"
        type="date"
        value={endDate}
        onChange={(e) => setEndDate(e.target.value)}
        size="small"
        slotProps={{ inputLabel: { shrink: true }, htmlInput: { 'aria-describedby': hintId } }}
        error={Boolean(error)}
      />
      <Typography
        id={hintId}
        role="status"
        aria-atomic="true"
        variant="caption"
        color={error ? 'error.main' : 'text.secondary'}
        sx={{ gridColumn: '1 / -1' }}
      >
        {error || 'End date is exclusive.'}
      </Typography>
    </Box>
  );
};

export default DateRangePicker;
