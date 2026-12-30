--!strict

-- Of numbers in order, 0 when there are none. `fraction` 0.5 is the median.
return function(sorted: { number }, fraction: number): number
	if #sorted == 0 then return 0 end
	return sorted[math.clamp(math.ceil(fraction * #sorted), 1, #sorted)]
end
